import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TriageSlot } from "../../shared/home.js";
import type {
	WaitingPr,
	WaitingRead,
	WaitingRepo,
} from "../home/homeService.js";
import {
	readOverviewSettings,
	saveOverviewSettings,
} from "../overviewSettings.js";
import { AUTO_EVERY_MS, AutoAnalysis, openWith } from "./auto.js";
import { AutoNoteFile } from "./autoNote.js";
import {
	type AddOptions,
	type QueuedPr,
	type QueuedReview,
	queueKey,
	TriageQueue,
} from "./queue.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const API = "acme/api";
const WEB = "acme/web";

/** Home as the reviewer has it: what waits on them, by repo. */
class FakeHome {
	viewer = "Octo";
	reads = 0;
	/** Holds a read until it settles. */
	hold: Promise<unknown> | null = null;
	repos = new Map<string, WaitingRepo>([[API, repoOf(API)]]);

	viewRepos = async () => [...this.repos.keys()];
	/** The repos each read asked GitHub for anew. */
	anew: string[][] = [];
	waiting = async (
		anew: (repo: string, login: string) => boolean = () => false,
	): Promise<WaitingRead> => {
		this.reads++;
		this.anew.push(
			[...this.repos.keys()].filter((repo) => anew(repo, this.viewer)),
		);
		await this.hold;
		return {
			viewer: this.viewer,
			repos: structuredClone([...this.repos.values()]),
		};
	};
	viewerLogin = async () => this.viewer;
	waitsNow = async (
		pr: QueuedPr,
	): Promise<(WaitingPr & { viewer: string }) | null> => {
		const repo = this.repos.get(`${pr.owner}/${pr.repo}`.toLowerCase());
		if (!repo || repo.failed) return null;
		const found = repo.prs.find((p) => p.number === pr.number && !p.hidden);
		return found ? { ...found, viewer: this.viewer } : null;
	};

	/** The PRs of a repo that wait, `n` or [n, head]; all of them open. */
	waits(name: string, ...prs: (number | [number, string])[]) {
		const repo = this.repos.get(name) ?? repoOf(name);
		repo.prs = prs.map((p) =>
			Array.isArray(p) ? waitingPr(name, p[0], p[1]) : waitingPr(name, p),
		);
		repo.open = [...new Set([...repo.open, ...repo.prs.map((p) => p.number)])];
		this.repos.set(name, repo);
	}
	set(name: string, change: Partial<WaitingRepo>) {
		Object.assign(this.repos.get(name) as WaitingRepo, change);
	}
}

function repoOf(repo: string): WaitingRepo {
	return { repo, failed: null, missing: [], prs: [], open: [] };
}
function waitingPr(name: string, number: number, head = A): WaitingPr {
	const [owner = "", repo = ""] = name.split("/");
	return { owner, repo, number, head, hidden: false };
}
const key = (n: number, repo = API) => `${repo}#${n}`;
const entry = (n: number, head = A, repo = API) => `${key(n, repo)}@${head}`;

/** One crb server's: its queue only says what it was given. */
class Server {
	readonly added: { key: string; options: AddOptions }[] = [];
	jobs = new Map<string, AddOptions>();
	/** The PRs whose triage has a request or an analysis for their head. */
	touched = new Set<string>();
	/** Holds the triages' reads until it settles. */
	hold: Promise<unknown> | null = null;
	slots: Record<string, TriageSlot> = {};
	/** Runs as the slots are read. */
	onSlots = () => {};
	readonly auto: AutoAnalysis;
	constructor(readonly home: FakeHome) {
		this.auto = new AutoAnalysis({
			home,
			slots: {
				read: async () => {
					this.onSlots();
					return this.slots;
				},
				touched: async (prs) => {
					await this.hold;
					return new Set(
						prs
							.filter((p) => this.touched.has(`${queueKey(p)}@${p.head}`))
							.map(queueKey),
					);
				},
			},
			queue: {
				add: (pr, options) => {
					this.added.push({ key: queueKey(pr), options });
					if (this.jobs.get(queueKey(pr))?.by === "human") return;
					this.jobs.set(queueKey(pr), options);
				},
				dropAuto: (keep = () => false) => {
					for (const [k, o] of this.jobs) {
						if (o.by === "auto" && !keep(k)) this.jobs.delete(k);
					}
				},
			},
			self: () => ({ pid: process.pid, port: 1 }),
		});
	}
	keys() {
		return this.added.map((a) => a.key);
	}
	/** The queue comes to `n`: what it may do. */
	async run(n: number, repo = API) {
		this.jobs.delete(key(n, repo));
		return this.auto.take(waitingPr(repo, n));
	}
	put(body: unknown) {
		return saveOverviewSettings(body, this.auto);
	}
}

let dir: string;
let home: FakeHome;
let server: Server;
const saved = {
	config: process.env.XDG_CONFIG_HOME,
	state: process.env.XDG_STATE_HOME,
};
const configFile = () => join(dir, "config", "carbonless", "config.json");
const noteFile = () => join(dir, "state", "carbonless", "triage-auto.json");
const config = (change: Record<string, unknown>) => {
	mkdirSync(dirname(configFile()), { recursive: true });
	const now = existsSync(configFile())
		? JSON.parse(readFileSync(configFile(), "utf8"))
		: {};
	writeFileSync(configFile(), JSON.stringify({ ...now, ...change }));
};
const note = () => JSON.parse(readFileSync(noteFile(), "utf8"));
const AGENT = { command: "claude-agent-acp", args: [], env: {} };
/** Turned on by the page, its first look at Home over. */
const on = async (s = server) => {
	const answer = await s.put({ auto: true });
	expect(answer).toMatchObject({ auto: true });
	await s.auto.settled();
};
/** Something held, and its release. */
const held = () => {
	let release = () => {};
	const until = new Promise<void>((r) => {
		release = r;
	});
	return { until, release };
};
let warned: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-triage-auto-"));
	process.env.XDG_CONFIG_HOME = join(dir, "config");
	process.env.XDG_STATE_HOME = join(dir, "state");
	config({ agent: AGENT });
	home = new FakeHome();
	server = new Server(home);
	warned = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
	await server.auto.stop();
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const [k, v] of [
		["XDG_CONFIG_HOME", saved.config],
		["XDG_STATE_HOME", saved.state],
	] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("automatic analysis (CAR-604)", () => {
	it("off: nothing is read, queued or written", async () => {
		home.waits(API, 1, 2);
		await server.auto.poll();
		expect(home.reads).toBe(0);
		expect(server.added).toEqual([]);
		expect(existsSync(noteFile())).toBe(false);
		expect(await server.auto.backlog()).toBeNull();
	});

	it("turned on, what waits then is the backlog: skipped, offered, never queued by itself", async () => {
		home.waits(API, 1, 2);
		home.set(API, {
			prs: [
				waitingPr(API, 1),
				waitingPr(API, 2),
				{ ...waitingPr(API, 3), hidden: true },
			],
			open: [1, 2, 3],
		});
		await on();
		expect(note()).toMatchObject({
			viewer: "octo",
			repos: [API],
			skipped: [entry(1), entry(2), entry(3)],
			tried: [],
		});
		const { overview } = JSON.parse(readFileSync(configFile(), "utf8"));
		expect(overview).toEqual({ auto: true, autoSince: note().since });
		// Snoozed ones are not offered.
		expect(await server.auto.backlog()).toEqual({
			waiting: 2,
			counting: false,
			error: null,
		});
		await server.auto.poll();
		await server.auto.poll();
		// Nor once the snooze ends: it waited then too.
		home.waits(API, 1, 2, 3);
		await server.auto.poll();
		expect(server.added).toEqual([]);
		expect((await server.auto.backlog())?.waiting).toBe(3);
	});

	it("the backlog is noted before the setting is on, so no poll in between queues it", async () => {
		home.waits(API, 1);
		let release = () => {};
		home.hold = new Promise<void>((r) => {
			release = r;
		});
		await server.put({ auto: true });
		// On, and Home not read yet: still counting, nothing queued.
		expect(note()).toMatchObject({ repos: [], skipped: [] });
		expect(await server.auto.backlog()).toEqual({
			waiting: 0,
			counting: true,
			error: null,
		});
		release();
		await server.auto.settled();
		expect((await server.auto.backlog())?.counting).toBe(false);
		expect(server.added).toEqual([]);
	});

	it("a backlog is read from GitHub anew, not from what Home held: turned on, a repo added, a note lost; else Home's cache does", async () => {
		await on();
		await server.auto.poll();
		expect(home.anew).toEqual([[API], []]);
		home.waits(WEB, 7);
		await server.auto.poll();
		await server.auto.poll();
		expect(home.anew.slice(2)).toEqual([[WEB], []]);
		writeFileSync(noteFile(), "{");
		await server.auto.poll();
		expect(home.anew.at(-1)).toEqual([API, WEB]);
	});

	it("turned on when it is on already changes nothing", async () => {
		home.waits(API, 1);
		await on();
		home.waits(API, 1, 2);
		const before = note();
		await on();
		expect(note()).toEqual(before);
	});

	it("a new PR is queued, behind what a person asked for and its agent ended after; so is a push to one of the backlog", async () => {
		home.waits(API, 1);
		await on();
		home.waits(API, [1, B], 2);
		await server.auto.poll();
		expect(server.added).toEqual([
			{ key: key(1), options: { by: "auto", endAfter: true } },
			{ key: key(2), options: { by: "auto", endAfter: true } },
		]);
	});

	it("a snoozed PR isn't queued until it is back", async () => {
		await on();
		home.waits(API, 1);
		home.set(API, { prs: [{ ...waitingPr(API, 1), hidden: true }] });
		await server.auto.poll();
		expect(server.added).toEqual([]);
		home.waits(API, 1);
		await server.auto.poll();
		expect(server.keys()).toEqual([key(1)]);
	});

	it("a head with any request or analysis in its triage is not queued, a person's too", async () => {
		await on();
		home.waits(API, 1, 2);
		server.touched.add(entry(1));
		await server.auto.poll();
		expect(server.keys()).toEqual([key(2)]);
	});

	it("one try per head: noted before the run opens anything, and never again, after a failure or a restart", async () => {
		await on();
		home.waits(API, 1);
		await server.auto.poll();
		let atOpen: unknown;
		const open = openWith(server.auto, async () => {
			atOpen = note().tried;
			throw new Error("git: no such ref");
		});
		await expect(open(waitingPr(API, 1), "auto")).rejects.toThrow(
			"no such ref",
		);
		expect(atOpen).toEqual([entry(1)]);

		server.added.length = 0;
		await server.auto.poll();
		const restarted = new Server(home);
		await restarted.auto.poll();
		expect([...server.added, ...restarted.added]).toEqual([]);
		expect(await restarted.run(1)).toBeNull();

		// The next push is another head.
		home.waits(API, [1, B]);
		await restarted.auto.poll();
		expect(restarted.keys()).toEqual([key(1)]);
	});

	it("a restart before its turn came loses nothing: the next poll queues it again", async () => {
		await on();
		home.waits(API, 1);
		await server.auto.poll();
		const restarted = new Server(home);
		await restarted.auto.poll();
		expect(restarted.keys()).toEqual([key(1)]);
	});

	it("of two servers that both queued a PR, one runs it", async () => {
		await on();
		const other = new Server(home);
		home.waits(API, 1);
		await Promise.all([server.auto.poll(), other.auto.poll()]);
		expect([...server.keys(), ...other.keys()]).toEqual([key(1), key(1)]);
		const takes = await Promise.all([server.run(1), other.run(1)]);
		expect(takes.filter((t) => t !== null)).toHaveLength(1);
		expect(note().tried).toEqual([entry(1)]);
	});

	it("many heads tried at once by two servers are all noted", async () => {
		await on();
		const other = new Server(home);
		const numbers = Array.from({ length: 12 }, (_, i) => i + 1);
		home.waits(API, ...numbers);
		await server.auto.poll();
		await Promise.all(
			numbers.map((n) => (n % 2 ? server.run(n) : other.run(n))),
		);
		expect(new Set(note().tried)).toEqual(
			new Set(numbers.map((n) => entry(n))),
		);
	});

	it("the head GitHub has as the run opens is tried too, and only once", async () => {
		await on();
		home.waits(API, 1);
		const take = await server.run(1);
		expect(await take?.mayAsk(A)).toBe(true);
		// Pushed since Home's read.
		expect(await take?.mayAsk(B)).toBe(true);
		expect(note().tried).toEqual([entry(1), entry(1, B)]);
		// Another run that comes to it doesn't ask.
		home.waits(API, 1, 2);
		const next = await server.run(2);
		home.waits(API, 1, [2, B]);
		const pushed = await server.run(2);
		expect(await next?.mayAsk(B)).toBe(false);
		expect(await pushed?.mayAsk(B)).toBe(true);
	});

	it("a PR whose turn comes when it no longer waits, or is snoozed, is passed over, and not used up", async () => {
		await on();
		home.waits(API, 1, 2);
		await server.auto.poll();
		home.waits(API, 2);
		home.set(API, { prs: [{ ...waitingPr(API, 2), hidden: true }] });
		expect(await server.run(1)).toBeNull();
		expect(await server.run(2)).toBeNull();
		expect(note().tried).toEqual([]);
	});

	it("one that stops waiting, or was tried elsewhere, leaves the queue at the next poll", async () => {
		await on();
		home.waits(API, 1, 2, 3);
		await server.auto.poll();
		expect([...server.jobs.keys()]).toEqual([key(1), key(2), key(3)]);
		home.waits(API, 1, 3);
		await new Server(home).run(1);
		await server.auto.poll();
		expect([...server.jobs.keys()]).toEqual([key(3)]);
	});

	it("the note is pruned only of PRs that are over: one of the backlog reviewed and asked for again, with no push, isn't new", async () => {
		home.waits(API, 1, 2);
		await on();
		home.waits(API, 2, 3);
		await server.run(3);
		await server.auto.poll();
		const kept = { skipped: [entry(1), entry(2)], tried: [entry(3)] };
		expect(note()).toMatchObject(kept);
		expect((await server.auto.backlog())?.waiting).toBe(1);
		home.waits(API, 1);
		await server.auto.poll();
		expect(note()).toMatchObject(kept);
		expect(server.keys()).toEqual([]);
		expect((await server.auto.backlog())?.waiting).toBe(1);
		// #2 and #3 are merged.
		home.set(API, { open: [1] });
		await server.auto.poll();
		expect(note()).toMatchObject({ skipped: [entry(1)], tried: [] });
		// A push to it is.
		home.waits(API, [1, B]);
		await server.auto.poll();
		expect(server.keys()).toEqual([key(1)]);
	});

	it("a read that failed or is partial concludes nothing from what is missing", async () => {
		home.waits(API, 1);
		await on();
		home.waits(API, 1, 2);
		await server.auto.poll();
		const before = note();
		for (const change of [
			{ failed: "GitHub unreachable" },
			{ failed: null, missing: [1, 2] },
		]) {
			home.set(API, { ...change, prs: [], open: [] });
			await server.auto.poll();
			expect(note()).toEqual(before);
			expect([...server.jobs.keys()]).toEqual([key(2)]);
		}
	});

	it("what a partial read does say counts: a new PR it holds is queued", async () => {
		await on();
		home.waits(API, 2);
		home.set(API, { missing: [1] });
		await server.auto.poll();
		expect(server.keys()).toEqual([key(2)]);
	});

	it("turned on while GitHub can't be read: what waits at the first whole read is the backlog", async () => {
		home.waits(API, 1);
		home.set(API, { failed: "GitHub unreachable" });
		await on();
		expect(await server.auto.backlog()).toEqual({
			waiting: 0,
			counting: false,
			error: "acme/api: GitHub unreachable",
		});
		home.set(API, { failed: null, missing: [2] });
		await server.auto.poll();
		expect(note()).toMatchObject({ repos: [], skipped: [] });
		home.waits(API, 1, 2);
		home.set(API, { missing: [] });
		await server.auto.poll();
		expect(server.added).toEqual([]);
		expect(await server.auto.backlog()).toEqual({
			waiting: 2,
			counting: false,
			error: null,
		});
	});

	it("with no repo on Home there is nothing to count, and nothing wrong", async () => {
		home.repos.clear();
		home.viewer = "";
		await on();
		expect(await server.auto.backlog()).toEqual({
			waiting: 0,
			counting: false,
			error: null,
		});
		home.waits(API, 1);
		await server.auto.poll();
		expect((await server.auto.backlog())?.error).toMatch(/login/);
		expect(note().repos).toEqual([]);
	});

	it("the last repo taken off Home, and crb restarted before it is back: its backlog is what waits then", async () => {
		await on();
		const api = home.repos.get(API) as WaitingRepo;
		home.repos.clear();
		// Nobody needed the login since the start.
		home.viewer = "";
		await new Server(home).auto.poll();
		expect(note()).toMatchObject({ repos: [], tried: [] });
		home.viewer = "Octo";
		home.repos.set(API, api);
		home.waits(API, 1, 2);
		await server.auto.poll();
		expect(server.added).toEqual([]);
		expect(note().skipped).toEqual([entry(1), entry(2)]);
	});

	it("a repo added to Home later brings its own backlog", async () => {
		await on();
		home.waits(WEB, 7, 8);
		await server.auto.poll();
		expect(server.added).toEqual([]);
		expect((await server.auto.backlog())?.waiting).toBe(2);
		home.waits(WEB, 7, 8, 9);
		await server.auto.poll();
		expect(server.keys()).toEqual([key(9, WEB)]);
		// Gone from Home and back: the same.
		const web = home.repos.get(WEB) as WaitingRepo;
		home.repos.delete(WEB);
		await server.auto.poll();
		expect(note()).toMatchObject({ repos: [API], skipped: [], tried: [] });
		expect([...server.jobs.keys()]).toEqual([]);
		home.repos.set(WEB, web);
		await server.auto.poll();
		expect(server.keys()).toEqual([key(9, WEB)]);
	});

	it.each([
		["half written", '{"since":"2026-12-31T10:00:00.000Z","skip'],
		["not a note", "[]"],
		["with a part missing", '{"since":"2026-12-31T10:00:00.000Z"}'],
	])("a note %s is a fresh start, said once", async (_, text) => {
		await on();
		home.waits(API, 1);
		writeFileSync(noteFile(), text);
		// Whatever was queued by it is not run on its word.
		expect(await server.run(1)).toBeNull();
		await server.auto.poll();
		await server.auto.poll();
		expect(server.added).toEqual([]);
		expect(note()).toMatchObject({ repos: [API], skipped: [entry(1)] });
		expect(
			warned.mock.calls
				.flat()
				.join("\n")
				.match(/triage-auto\.json/g),
		).toHaveLength(1);
	});

	it("so is one that is gone, one of another turning on, and another GitHub login", async () => {
		await on();
		home.waits(API, 1);
		rmSync(noteFile());
		await server.auto.poll();
		expect(note().skipped).toEqual([entry(1)]);

		home.waits(API, 1, 2);
		config({ overview: { auto: true, autoSince: "2026-12-01T00:00:00.000Z" } });
		await server.auto.poll();
		expect(note()).toMatchObject({
			since: "2026-12-01T00:00:00.000Z",
			skipped: [entry(1), entry(2)],
		});

		home.waits(API, 1, 2, 3);
		home.viewer = "someone-else";
		await server.auto.poll();
		// Home held these for the other login: read from GitHub now.
		expect(home.anew.at(-1)).toEqual([API]);
		expect(note()).toMatchObject({
			viewer: "someone-else",
			skipped: [entry(1), entry(2), entry(3)],
		});
		expect(server.added).toEqual([]);
	});

	it("a note that can't be written queues nothing, and says so once", async () => {
		await on();
		home.waits(API, 1);
		vi.spyOn(AutoNoteFile.prototype, "change").mockRejectedValue(
			new Error("ENOSPC: no space left"),
		);
		await server.auto.poll();
		await server.auto.poll();
		expect(server.added).toEqual([]);
		expect(await server.run(1)).toBeNull();
		expect((await server.auto.backlog())?.error).toMatch(/ENOSPC/);
		expect(
			warned.mock.calls
				.flat()
				.join("\n")
				.match(/ENOSPC/g),
		).toHaveLength(1);
	});

	it("turned off: what it queued goes, a person's stays, the note is removed, and nothing is read again", async () => {
		home.waits(API, 1);
		await on();
		home.waits(API, 1, 2, 3, 4);
		await server.auto.poll();
		server.jobs.set(key(3), { by: "human", endAfter: false });
		const running = await server.run(2);
		await server.auto.poll();
		const answer = await server.put({ auto: false });
		expect(answer).toMatchObject({ auto: false });
		expect([...server.jobs]).toEqual([
			[key(3), { by: "human", endAfter: false }],
		]);
		expect(existsSync(noteFile())).toBe(false);
		const { reads } = home;
		await server.auto.poll();
		expect(home.reads).toBe(reads);
		// A run that had not asked yet doesn't.
		expect(await running?.mayAsk(A)).toBe(false);
		// On again: a fresh start.
		await on();
		expect(note()).toMatchObject({
			skipped: [entry(1), entry(2), entry(3), entry(4)],
			tried: [],
		});
	});

	it("off and on again before a run asked: its PR is of the new backlog, and it doesn't ask", async () => {
		await on();
		home.waits(API, 1);
		await server.auto.poll();
		const take = await server.run(1);
		await server.put({ auto: false });
		await on();
		expect(note().skipped).toEqual([entry(1)]);
		expect(await take?.mayAsk(A)).toBe(false);
	});

	it("what one server queued, the other turned off and on again: of the new backlog, so passed over", async () => {
		await on();
		const other = new Server(home);
		home.waits(API, 1);
		await other.auto.poll();
		expect(other.keys()).toEqual([key(1)]);
		await server.put({ auto: false });
		await on();
		expect(note()).toMatchObject({ skipped: [entry(1)], tried: [] });
		expect(await other.run(1)).toBeNull();
		expect(note().tried).toEqual([]);
	});

	it("off and on again during a slow open of a PR pushed since: it doesn't ask, whether or not the new backlog is noted yet", async () => {
		await on();
		home.waits(API, 1);
		await server.auto.poll();
		const take = await server.run(1);
		home.waits(API, [1, B]);
		await server.put({ auto: false });
		const { until, release } = held();
		home.hold = until;
		await server.put({ auto: true });
		expect(note()).toMatchObject({ repos: [], skipped: [] });
		expect(await take?.mayAsk(B)).toBe(false);
		release();
		await server.auto.settled();
		expect(note()).toMatchObject({ repos: [API], skipped: [entry(1, B)] });
		expect(await take?.mayAsk(B)).toBe(false);
		expect(note().tried).toEqual([]);
	});

	it("off and on again with its repo not read whole since: neither what waits for its turn nor a run that opens goes on", async () => {
		home.waits(WEB, 7);
		await on();
		home.waits(API, 1, 2);
		await server.auto.poll();
		const take = await server.run(1);
		await server.put({ auto: false });
		home.set(API, { missing: [3] });
		await on();
		// The other repo's backlog is noted, this one's isn't.
		expect(note()).toMatchObject({ viewer: "octo", repos: [WEB] });
		expect(await take?.mayAsk(B)).toBe(false);
		expect(await server.run(2)).toBeNull();
		expect(note().tried).toEqual([]);
	});

	it("a PR queued for one GitHub login never runs for another, nor asks if it changes as the run opens", async () => {
		await on();
		home.waits(API, 1, 2);
		await server.auto.poll();
		const take = await server.run(1);
		home.viewer = "someone-else";
		expect(await server.run(2)).toBeNull();
		expect(note().tried).toEqual([entry(1)]);
		expect(await take?.mayAsk(A)).toBe(false);
		expect(await take?.mayAsk(B)).toBe(false);
		await server.auto.analyzeBacklog();
		expect(note()).toMatchObject({ viewer: "octo", tried: [entry(1)] });
	});

	it("turned off and on while a poll is under way: Home is read again for the new backlog", async () => {
		await on();
		const { until, release } = held();
		home.hold = until;
		const poll = server.auto.poll();
		await vi.waitFor(() => expect(home.reads).toBe(2));
		await server.put({ auto: false });
		await server.put({ auto: true });
		home.waits(API, 1);
		release();
		await poll;
		await server.auto.settled();
		expect(home.reads).toBe(3);
		expect(note()).toMatchObject({ repos: [API], skipped: [entry(1)] });
	});

	it("turned off while a poll reads the triages: it queues nothing after", async () => {
		await on();
		home.waits(API, 1);
		const { until, release } = held();
		server.hold = until;
		const poll = server.auto.poll();
		await vi.waitFor(() => expect(home.reads).toBe(2));
		// Noted, and on to the triages.
		await new AutoNoteFile(() => ({ pid: process.pid, port: 2 })).change(
			async () => ({ answer: null }),
		);
		await server.put({ auto: false });
		release();
		await poll;
		expect(server.added).toEqual([]);
	});

	it("off by hand and on again as a poll is about to remove the note: it stays", async () => {
		await on();
		home.waits(API, 1);
		await server.run(1);
		const before = readFileSync(configFile(), "utf8");
		// Another server is on the note.
		const lock = join(dirname(noteFile()), "triage-auto", "claim.json");
		const theirs = { pid: process.pid, port: 2, token: "theirs" };
		writeFileSync(lock, JSON.stringify(theirs));
		config({ overview: { auto: false } });
		const read = vi.spyOn(AutoNoteFile.prototype, "change");
		const poll = server.auto.poll();
		await vi.waitFor(() => expect(read).toHaveBeenCalled());
		writeFileSync(configFile(), before);
		rmSync(lock);
		await poll;
		expect(note().tried).toEqual([entry(1)]);
	});

	it("the backlog's triages are read before the note is locked", async () => {
		home.waits(API, 1);
		await on();
		const lock = join(dirname(noteFile()), "triage-auto", "claim.json");
		const locked: boolean[] = [];
		server.onSlots = () => locked.push(existsSync(lock));
		await server.auto.analyzeBacklog();
		expect(server.keys()).toEqual([key(1)]);
		expect(locked).toEqual([false]);
	});

	it("turned off while a poll reads Home: that poll queues nothing", async () => {
		await on();
		home.waits(API, 1);
		let release = () => {};
		home.hold = new Promise<void>((r) => {
			release = r;
		});
		const poll = server.auto.poll();
		await vi.waitFor(() => expect(home.reads).toBe(2));
		await server.put({ auto: false });
		release();
		await poll;
		expect(server.added).toEqual([]);
		expect(existsSync(noteFile())).toBe(false);
	});

	it("turned off by hand in config.json, or by another server: this one's queue lets them go too", async () => {
		await on();
		home.waits(API, 1);
		await server.auto.poll();
		config({ overview: { auto: false } });
		expect(await server.run(1)).toBeNull();
		await server.auto.poll();
		expect(server.jobs.size).toBe(0);
		expect(existsSync(noteFile())).toBe(false);
	});

	it("a config.json that doesn't read is not the setting off: nothing is read, and the note stays", async () => {
		await on();
		const text = readFileSync(configFile(), "utf8");
		writeFileSync(configFile(), text.slice(0, -5));
		const { reads } = home;
		await server.auto.poll();
		expect(home.reads).toBe(reads);
		expect(note().repos).toEqual([API]);
	});

	it("without an agent it can't be turned on; one removed meanwhile pauses it", async () => {
		config({ agent: null });
		expect(await server.put({ auto: true })).toEqual({
			error: "No agent is configured",
		});
		expect(await readOverviewSettings()).toMatchObject({
			auto: false,
			agent: false,
		});
		config({ agent: AGENT });
		await on();
		home.waits(API, 1);
		await server.auto.poll();
		config({ agent: null });
		const { reads } = home;
		expect(await server.run(1)).toBeNull();
		await server.auto.poll();
		expect(home.reads).toBe(reads);
		expect(server.jobs.size).toBe(0);
		expect(await server.auto.backlog()).toBeNull();
		expect(await readOverviewSettings()).toMatchObject({
			auto: true,
			agent: false,
		});
		// Still possible to turn off, and it goes on where it was with one.
		config({ agent: AGENT });
		server.added.length = 0;
		await server.auto.poll();
		expect(server.keys()).toEqual([key(1)]);
	});

	it("a poll's failure is said once and the next poll tries again", async () => {
		await on();
		home.waits(API, 1);
		home.set(API, { failed: "Rate limited by GitHub" });
		await server.auto.poll();
		await server.auto.poll();
		const said = () =>
			warned.mock.calls
				.flat()
				.filter((m: unknown) => /Rate limited/.test(String(m)));
		expect(said()).toHaveLength(1);
		expect((await server.auto.backlog())?.error).toMatch(/Rate limited/);
		home.set(API, { failed: null });
		await server.auto.poll();
		expect(server.keys()).toEqual([key(1)]);
		expect((await server.auto.backlog())?.error).toBeNull();
		home.set(API, { failed: "Rate limited by GitHub" });
		await server.auto.poll();
		expect(said()).toHaveLength(2);
	});

	it("Analyze the N waiting: a person's, each agent ended after, and the offer goes for good", async () => {
		home.waits(API, 1, 2, 3, 4, [5, A]);
		await on();
		server.slots = {
			[key(1)]: {
				state: "done",
				path: "quick",
				reason: "",
				score: 1,
				older: false,
			},
			[key(2)]: { state: "none" },
		};
		// #4 was merged, #5 pushed: that head is no backlog.
		home.waits(API, 1, 2, 3, [5, B]);
		await server.auto.poll();
		server.jobs.clear();
		server.added.length = 0;
		expect((await server.auto.backlog())?.waiting).toBe(2);
		await server.auto.analyzeBacklog();
		expect(server.added).toEqual([
			{ key: key(2), options: { by: "human", endAfter: true } },
			{ key: key(3), options: { by: "human", endAfter: true } },
		]);
		expect((await server.auto.backlog())?.waiting).toBe(0);
		// Whatever became of them, the setting leaves those heads alone.
		server.added.length = 0;
		await server.auto.poll();
		expect(server.keys()).not.toContain(key(2));
		expect(server.keys()).not.toContain(key(3));
		await server.auto.analyzeBacklog();
		expect(server.keys()).not.toContain(key(2));
	});

	it("after a restart the offer is counted anew when Settings asks, never from the note alone: nothing queued, the first poll still to come", async () => {
		home.waits(API, 1, 2, 3, 4, 5);
		await on();
		home.waits(API, 5, 6);
		await server.auto.poll();
		expect((await server.auto.backlog())?.waiting).toBe(1);

		const restarted = new Server(home);
		const poll = vi.spyOn(restarted.auto, "poll");
		const { until, release } = held();
		home.hold = until;
		const { reads } = home;
		const before = note();
		const counting = { waiting: 0, counting: true, error: null };
		expect(await restarted.auto.backlog()).toEqual(counting);
		// Asked again meanwhile: one look for them all.
		expect(await restarted.auto.backlog()).toEqual(counting);
		await vi.waitFor(() => expect(home.reads).toBe(reads + 1));
		release();
		await restarted.auto.settled();
		expect(await restarted.auto.backlog()).toEqual({
			waiting: 1,
			counting: false,
			error: null,
		});
		expect(home.reads).toBe(reads + 1);
		// Home's cache where it is fresh.
		expect(home.anew.at(-1)).toEqual([]);
		expect(poll).not.toHaveBeenCalled();
		expect(restarted.added).toEqual([]);
		expect(note()).toEqual(before);
	});

	it("after a restart with GitHub out of reach, the offer is an error and no number; asked again, it is counted", async () => {
		home.waits(API, 1, 2);
		await on();
		home.set(API, { failed: "GitHub unreachable" });
		const restarted = new Server(home);
		await restarted.auto.backlog();
		await restarted.auto.settled();
		expect(await restarted.auto.backlog()).toEqual({
			waiting: 0,
			counting: false,
			error: "acme/api: GitHub unreachable",
		});
		await restarted.auto.settled();
		home.set(API, { failed: null });
		await restarted.auto.backlog();
		await restarted.auto.settled();
		expect(await restarted.auto.backlog()).toEqual({
			waiting: 2,
			counting: false,
			error: null,
		});
	});

	it("turned off while the offer is being counted: the look leaves nothing behind", async () => {
		home.waits(API, 1);
		await on();
		const restarted = new Server(home);
		const { until, release } = held();
		home.hold = until;
		const { reads } = home;
		await restarted.auto.backlog();
		await vi.waitFor(() => expect(home.reads).toBe(reads + 1));
		await restarted.put({ auto: false });
		home.set(API, { failed: "GitHub unreachable" });
		release();
		await restarted.auto.settled();
		home.set(API, { failed: null });
		await on(restarted);
		expect(await restarted.auto.backlog()).toEqual({
			waiting: 1,
			counting: false,
			error: null,
		});
		expect(warned).not.toHaveBeenCalled();
	});

	it("Analyze the N waiting leaves what couldn't be read, still offered; with the setting off it is refused", async () => {
		home.waits(API, 1);
		home.waits(WEB, 7);
		await on();
		home.set(WEB, { failed: "GitHub unreachable" });
		await server.auto.analyzeBacklog();
		expect(server.keys()).toEqual([key(1)]);
		expect((await server.auto.backlog())?.waiting).toBe(1);
		await server.put({ auto: false });
		await expect(server.auto.analyzeBacklog()).rejects.toThrow(/off/);
	});

	it("polls every 5 minutes, the first one waiting its turn, one at a time, and none once stopped", async () => {
		await on();
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const { reads } = home;
		const restarted = new Server(home);
		const poll = vi.spyOn(restarted.auto, "poll");
		restarted.auto.start();
		vi.advanceTimersByTime(AUTO_EVERY_MS - 1);
		expect(poll).not.toHaveBeenCalled();
		let release = () => {};
		home.hold = new Promise<void>((r) => {
			release = r;
		});
		vi.advanceTimersByTime(1);
		await vi.waitFor(() => expect(home.reads).toBe(reads + 1));
		vi.advanceTimersByTime(AUTO_EVERY_MS * 3);
		expect(home.reads).toBe(reads + 1);
		home.waits(API, 1);
		const stopped = restarted.auto.stop();
		release();
		await stopped;
		expect(restarted.added).toEqual([]);
		vi.advanceTimersByTime(AUTO_EVERY_MS);
		expect(home.reads).toBe(reads + 1);
		expect(AUTO_EVERY_MS).toBe(300_000);
	});

	it("through the real queue: one that no longer waits is passed over, a new one asked for by the setting", async () => {
		await on();
		home.waits(API, 1, 2);
		const asked: string[] = [];
		const queue = new TriageQueue({
			dir: join(dir, "queue"),
			self: () => ({ pid: process.pid, port: 1 }),
			pollMs: 1,
			open: openWith(server.auto, async (pr, mayAsk) => {
				const review: QueuedReview = {
					ask: async (by) => {
						if (!(await mayAsk?.(A))) return "done";
						asked.push(`${pr.number} ${by}`);
						return "started";
					},
					look: async () => "answered",
					leave: async () => {},
				};
				return review;
			}),
		});
		try {
			home.waits(API, 2);
			queue.add(waitingPr(API, 1), { by: "auto", endAfter: true });
			queue.add(waitingPr(API, 2), { by: "auto", endAfter: true });
			await vi.waitFor(() => expect(queue.idle()).toBe(true));
			expect(asked).toEqual(["2 auto"]);
			expect(queue.stateOf(key(1))).toBeNull();
		} finally {
			await queue.close();
		}
	});
});
