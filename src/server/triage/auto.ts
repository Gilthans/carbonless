/**
 * The automatic analysis of new PRs (CAR-604, spec decision 2, "The automatic
 * queue"): off by default. While it is on, Home's attention set is read every
 * 5 minutes, and each PR that newly waits on the reviewer, or was pushed, is
 * added to the queue. It spends the reviewer's tokens, so whatever is in
 * doubt is not queued:
 *
 * - A repo's PRs are queued only once its backlog is noted: what waited when
 *   the setting went on, or when the repo came to Home. A note that is gone,
 *   doesn't read, or is of another login or turning on starts afresh.
 * - A head is tried once, noted before its run opens anything, by one of the
 *   servers that share the state dir.
 * - A read that failed, or is partial, says nothing of what it doesn't hold.
 *
 * Reads GitHub as Home does, through its cache, and writes nothing there.
 */
import type { AutoBacklog } from "../../shared/triage.js";
import type { Holder } from "../agent/claim.js";
import { readConfig } from "../config.js";
import type {
	HomeService,
	WaitingPr,
	WaitingRead,
	WaitingRepo,
} from "../home/homeService.js";
import { type TriageSlotReader, toAsk } from "../home/triageSlots.js";
import { oneError } from "../oneError.js";
import type { AutoSwitch } from "../overviewSettings.js";
import { type AutoNote, AutoNoteFile, type NoteRead } from "./autoNote.js";
import {
	type AddOptions,
	type QueuedPr,
	type QueuedReview,
	queueKey,
	type TriageQueue,
} from "./queue.js";

/** How often the attention set is read while the setting is on (call 15). */
export const AUTO_EVERY_MS = 5 * 60_000;

/**
 * Whether `crb serve` polls on its own: always, except under the test harness
 * (`$CRB_TEST_HOOKS`), whose hook polls instead (testHooks.ts).
 */
export const autoPollOn = (testHooks: string | null): boolean => !testHooks;

export interface AutoDeps {
	home: Pick<HomeService, "waiting" | "waitsNow" | "viewRepos">;
	slots: Pick<TriageSlotReader, "read" | "touched">;
	queue: Pick<TriageQueue, "add" | "dropAuto">;
	/** This server, for the note's lock. */
	self: () => Holder;
}

/** The setting as config.json has it now. */
type Setting =
	| { state: "off" | "no-agent" | "unreadable" }
	| { state: "on"; since: string | undefined };

/** An automatic run's right to its one try. */
export interface Take {
	/** Whether it may ask for `head`, the PR's as GitHub has it now. */
	mayAsk(head: string): Promise<boolean>;
}

const entryOf = (pr: QueuedPr, head: string) => `${queueKey(pr)}@${head}`;
/** An entry's `owner/repo` and PR number. */
const partsOf = (entry: string) => {
	const m = /^(.*)#(\d+)@/.exec(entry);
	return { repo: m?.[1] ?? "", number: Number(m?.[2]) };
};
const whole = (r: WaitingRepo) => r.failed === null && r.missing.length === 0;

export class AutoAnalysis implements AutoSwitch {
	readonly #deps: AutoDeps;
	readonly #note: AutoNoteFile;
	/** Each repo as last read, for the offer. */
	readonly #seen = new Map<string, WaitingRepo>();
	#polling: Promise<void> | null = null;
	/** The look at Home that follows turning it on. */
	#first: Promise<void> = Promise.resolve();
	/** Counts what ends a poll under way: turned off here, or crb stopping. */
	#ended = 0;
	#stopped = false;
	#timer: NodeJS.Timeout | null = null;
	/** Why the last look at Home isn't whole, or came to nothing; null: it is. */
	#unread: string | null = null;
	/** The last trouble logged of each kind: said once, not at every poll. */
	readonly #said = new Map<string, string>();

	constructor(deps: AutoDeps) {
		this.#deps = deps;
		this.#note = new AutoNoteFile(deps.self);
	}

	/** Polls every AUTO_EVERY_MS from now on: never at once, however often crb restarts. */
	start(): void {
		this.#timer ??= setInterval(() => void this.poll(), AUTO_EVERY_MS);
		this.#timer.unref();
	}

	/** Nothing more is queued; resolves once the poll under way is over. */
	async stop(): Promise<void> {
		this.#stopped = true;
		this.#ended++;
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = null;
		await this.settled();
	}

	/** Once no poll is under way (tests, stop). */
	async settled(): Promise<void> {
		await this.#first;
		await this.#polling;
	}

	/** One poll; one under way is joined. Never rejects. */
	poll(): Promise<void> {
		this.#polling ??= this.#round()
			.then(
				() => this.#say("poll", null),
				(error) => {
					this.#unread = oneError(error);
					this.#say("poll", this.#unread);
				},
			)
			.finally(() => {
				this.#polling = null;
			});
		return this.#polling;
	}

	// AutoSwitch: what saving the setting does (overviewSettings.ts).

	/** Before config.json says on: nothing noted yet, so nothing can be queued. */
	begin(since: string): Promise<void> {
		return this.#note.change(async () => ({
			note: { since, viewer: "", repos: [], skipped: [], tried: [] },
			answer: undefined,
		}));
	}

	/** On: Home is read behind the answer, and what waits now is the backlog. */
	began(): void {
		this.#first = (async () => {
			// One from before it was on noted nothing.
			await this.#polling;
			if (!this.#stopped) await this.poll();
		})();
	}

	/** Off: what waits for its turn goes; the run under way ends by itself. */
	async end(): Promise<void> {
		this.#ended++;
		this.#deps.queue.dropAuto();
		this.#seen.clear();
		this.#unread = null;
		try {
			await this.#note.change(async () => ({ note: null, answer: undefined }));
		} catch (error) {
			// On again starts a new note, this one left or not.
			this.#say("poll", oneError(error));
		}
	}

	/**
	 * The right to analyze a PR the setting queued, as its turn comes: null
	 * where there is nothing to do any more. Its head is noted as tried by
	 * then, so nothing that goes wrong from here on leads to a second try.
	 */
	async take(pr: QueuedPr): Promise<Take | null> {
		try {
			if ((await this.#setting()).state !== "on") return null;
			const now = await this.#deps.home.waitsNow(pr);
			if (!now || !(await this.#try(now, now.head))) return null;
			return {
				mayAsk: async (head) => {
					try {
						if ((await this.#setting()).state !== "on") return false;
						// Its own try stands only while the note holds it: off and on
						// again since, the head is of the backlog.
						return head === now.head
							? await this.#tried(entryOf(now, head))
							: await this.#try(now, head);
					} catch (error) {
						this.#say("poll", oneError(error));
						return false;
					}
				},
			};
		} catch (error) {
			// Not tried: the next poll may queue it again.
			this.#say("poll", oneError(error));
			return null;
		}
	}

	async #tried(entry: string): Promise<boolean> {
		const note = await this.#note.read();
		return Boolean(
			note && !("unreadable" in note) && note.tried.includes(entry),
		);
	}

	#try(pr: QueuedPr, head: string): Promise<boolean> {
		const entry = entryOf(pr, head);
		return this.#note.change<boolean>(async (was) => {
			if (
				!was ||
				"unreadable" in was ||
				!was.repos.includes(partsOf(entry).repo) ||
				was.skipped.includes(entry) ||
				was.tried.includes(entry)
			) {
				return { answer: false };
			}
			return { note: { ...was, tried: [...was.tried, entry] }, answer: true };
		});
	}

	/** What the settings offer; null while it does nothing (off, or no agent). */
	async backlog(): Promise<AutoBacklog | null> {
		if ((await this.#setting()).state !== "on") return null;
		const read = await this.#note.read();
		const note = read && !("unreadable" in read) ? read : null;
		const repos = await this.#deps.home.viewRepos();
		const offered = note ? await this.#offered(note, this.#seen) : [];
		return {
			waiting: offered.length,
			counting:
				this.#unread === null && repos.some((r) => !note?.repos.includes(r)),
			error: this.#unread,
		};
	}

	/**
	 * Analyzes the backlog, on the reviewer's press: theirs, and each agent
	 * ends once its analysis is stored (call 26). The offer goes with it: the
	 * heads count as tried. A repo that can't be read keeps its own.
	 */
	async analyzeBacklog(): Promise<void> {
		if ((await this.#setting()).state !== "on") {
			throw new AutoOffError("Automatic analysis is off");
		}
		const read = await this.#deps.home.waiting();
		this.#notice(read);
		const now = new Map(
			read.repos.filter((r) => r.failed === null).map((r) => [r.repo, r]),
		);
		const asked = await this.#note.change<WaitingPr[]>(async (was) => {
			if (!was || "unreadable" in was) return { answer: [] };
			const entries = new Set(await this.#offered(was, now));
			const prs = [...now.values()].flatMap((r) =>
				r.prs.filter((p) => entries.has(entryOf(p, p.head))),
			);
			const took = new Set(prs.map((p) => entryOf(p, p.head)));
			return {
				note: {
					...was,
					skipped: was.skipped.filter((e) => !took.has(e)),
					tried: [...new Set([...was.tried, ...took])],
				},
				answer: prs,
			};
		});
		for (const { owner, repo, number } of asked) {
			this.#deps.queue.add(
				{ owner, repo, number },
				{ by: "human", endAfter: true },
			);
		}
	}

	/** The backlog's entries an analysis would add anything to; those of a repo `repos` lacks count too. */
	async #offered(
		note: AutoNote,
		repos: ReadonlyMap<string, WaitingRepo>,
	): Promise<string[]> {
		if (note.skipped.length === 0) return [];
		const slots = await this.#deps.slots.read();
		return note.skipped.filter((entry) => {
			const { repo, number } = partsOf(entry);
			const slot = slots[`${repo}#${number}`];
			if (slot && !toAsk(slot)) return false;
			const read = repos.get(repo);
			if (!read || read.failed !== null || read.missing.includes(number)) {
				return true;
			}
			return read.prs.some((p) => !p.hidden && entryOf(p, p.head) === entry);
		});
	}

	async #round(): Promise<void> {
		const { queue, slots, home } = this.#deps;
		const setting = await this.#setting();
		if (setting.state === "unreadable") return;
		if (setting.state !== "on") {
			queue.dropAuto();
			// Off by hand, or by another server: on again is a fresh start.
			if (setting.state === "off" && (await this.#note.read()) !== null) {
				await this.#note.change(async () => ({
					// Unless it went on since.
					...((await this.#setting()).state === "off" ? { note: null } : {}),
					answer: undefined,
				}));
			}
			return;
		}
		const ended = this.#ended;
		const over = () => this.#ended !== ended || this.#stopped;
		// A backlog is what waits now: an older read of Home would leave out a PR
		// that came since, and it would pass for a new one.
		const noted = noteFor(await this.#note.read(), setting.since)?.repos;
		const read = await home.waiting((repo) => !noted?.includes(repo));
		if (over()) return;
		this.#notice(read);
		if (!read.viewer) return;
		const fresh = await this.#note.change<WaitingPr[] | null>(async (was) => {
			// Looked at again now that no other server can change the note.
			const now = await this.#setting();
			if (over() || now.state !== "on") return { answer: null };
			return sift(this.#standing(was, now.since, read.viewer), read);
		});
		if (!fresh) return;
		const touched =
			fresh.length > 0 ? await slots.touched(fresh) : new Set<string>();
		if (over()) return;
		const wanted = fresh.filter((pr) => !touched.has(queueKey(pr)));
		const keys = new Set(wanted.map(queueKey));
		// What no longer waits, or was tried by another server, goes; what a
		// read that isn't whole doesn't tell of stays.
		const unsure = new Set(
			read.repos.filter((r) => !whole(r)).map((r) => r.repo),
		);
		queue.dropAuto(
			(key) => keys.has(key) || unsure.has(key.slice(0, key.lastIndexOf("#"))),
		);
		for (const { owner, repo, number } of wanted) {
			queue.add({ owner, repo, number }, { by: "auto", endAfter: true });
		}
	}

	/** The note to go by: the stored one, or a fresh start. */
	#standing(was: NoteRead, since: string | undefined, login: string): AutoNote {
		const viewer = login.toLowerCase();
		const note = noteFor(was, since);
		if (was && "unreadable" in was) {
			this.#say(
				"unreadable",
				`triage-auto.json doesn't read (${was.unreadable}): the PRs that wait now count as the backlog`,
			);
		} else if (note && (note.viewer === "" || note.viewer === viewer)) {
			this.#say("unreadable", null);
			return { ...note, viewer };
		}
		return {
			since: since ?? new Date().toISOString(),
			viewer,
			repos: [],
			skipped: [],
			tried: [],
		};
	}

	/** Keeps what a read of Home said, for the offer, and says what it couldn't. */
	#notice(read: WaitingRead): void {
		const listed = new Set(read.repos.map((r) => r.repo));
		for (const repo of this.#seen.keys()) {
			if (!listed.has(repo)) this.#seen.delete(repo);
		}
		const problems: string[] = [];
		for (const r of read.repos) {
			if (r.failed === null) this.#seen.set(r.repo, r);
			if (r.failed !== null) problems.push(`${r.repo}: ${r.failed}`);
			else if (r.missing.length > 0) {
				const numbers = r.missing.map((n) => `#${n}`).join(", ");
				problems.push(`${r.repo}: ${numbers} not read from GitHub`);
			}
		}
		const nobody = !read.viewer && read.repos.length > 0;
		this.#unread = nobody
			? "Your GitHub login couldn't be read"
			: problems.length > 0
				? problems.join("; ")
				: null;
		this.#say("home", this.#unread);
	}

	async #setting(): Promise<Setting> {
		const { config, problems } = await readConfig();
		// Not JSON: its defaults say nothing of the setting.
		if (problems.some((p) => p.startsWith("config.json"))) {
			return { state: "unreadable" };
		}
		if (!config.overview?.auto) return { state: "off" };
		if (!config.agent) return { state: "no-agent" };
		return { state: "on", since: config.overview.autoSince };
	}

	/** Logs `trouble` unless it is what was logged last; null: it is over. */
	#say(kind: string, trouble: string | null): void {
		if (trouble === null) {
			this.#said.delete(kind);
			return;
		}
		if (this.#said.get(kind) === trouble) return;
		this.#said.set(kind, trouble);
		console.warn(`crb: automatic analysis: ${trouble}`);
	}
}

/** The note, where it is one of the turning on config.json names; null otherwise. */
const noteFor = (was: NoteRead, since: string | undefined): AutoNote | null =>
	was && !("unreadable" in was) && (since === undefined || was.since === since)
		? was
		: null;

/** The setting is off: nothing is offered (HTTP 409). */
export class AutoOffError extends Error {}

/**
 * What a read of Home makes of the note: the PRs to queue, unless their
 * triage says otherwise, and the note after it. Pure.
 */
function sift(
	note: AutoNote,
	read: WaitingRead,
): { note: AutoNote; answer: WaitingPr[] } {
	const listed = new Set(read.repos.map((r) => r.repo));
	const kept = (entry: string) => listed.has(partsOf(entry).repo);
	const repos = note.repos.filter((r) => listed.has(r));
	let skipped = note.skipped.filter(kept);
	let tried = note.tried.filter(kept);
	const fresh: WaitingPr[] = [];
	for (const r of read.repos) {
		if (r.failed !== null) continue;
		const entries = r.prs.map((p) => entryOf(p, p.head));
		if (!repos.includes(r.repo)) {
			// Its backlog, once it is known whole. Nothing of it is queued before.
			if (!whole(r)) continue;
			repos.push(r.repo);
			skipped.push(...entries);
			continue;
		}
		if (whole(r)) {
			const waits = new Set(r.prs.map((p) => p.number));
			const open = new Set(r.open);
			const here = (entry: string, numbers: ReadonlySet<number>) => {
				const { repo, number } = partsOf(entry);
				return repo !== r.repo || numbers.has(number);
			};
			skipped = skipped.filter((e) => here(e, waits));
			tried = tried.filter((e) => here(e, open));
		}
		const left = new Set([...skipped, ...tried]);
		fresh.push(
			...r.prs.filter((p, i) => !p.hidden && !left.has(entries[i] as string)),
		);
	}
	return { note: { ...note, repos, skipped, tried }, answer: fresh };
}

/**
 * The queue's `open` with the setting in it: a run of the setting's first
 * takes its PR's one try, and asks only for a head it may; null: passed over.
 */
export const openWith =
	(
		auto: Pick<AutoAnalysis, "take">,
		open: (pr: QueuedPr, mayAsk?: Take["mayAsk"]) => Promise<QueuedReview>,
	) =>
	async (pr: QueuedPr, by: AddOptions["by"]): Promise<QueuedReview | null> => {
		if (by !== "auto") return open(pr);
		const take = await auto.take(pr);
		return take && open(pr, take.mayAsk);
	};
