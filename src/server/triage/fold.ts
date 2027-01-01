/**
 * The triage ref's fold (CAR-604, spec "Storage", "Fold" and "Reading"):
 * the analyses, the reviewer's edits on top of the one shown, the path they
 * chose and what became of its post. Pure: what the ref can't say (its tip,
 * the patch set of a head, the run's turn) the reader adds. Nothing here is
 * read by the progress fold: no triage can mark a line (principle 2).
 */
import type { AgentIdentity } from "../../shared/agent.js";
import {
	type Analysis,
	type Ask,
	type Dimension,
	type Evidence,
	emptyTriage,
	type Landing,
	landingAfter,
	type Path,
	type Score,
	type Shown,
	type ShownAnalysis,
	type ShownAsk,
	type ShownDimension,
	type ShownEvidence,
	type SuggestionField,
	type Target,
	type TargetField,
	type TriageView,
} from "../../shared/triage.js";
import { cleanValue } from "../../shared/triageLimits.js";
import { identityView } from "../chapters/view.js";
import {
	type CrbEvent,
	type EventOf,
	isTriageEvent,
	type TriageEvent,
} from "../review/events.js";

/** An analysis as the ref holds it: its event's id, time (ms) and agent. */
export interface StoredAnalysis extends Analysis {
	id: string;
	at: number;
	agent: AgentIdentity;
}

/** What a path posted, or was to post, and what became of it. */
export interface StoredPost {
	clientId: string;
	path: Path;
	head: string;
	/** When the path was chosen (ms). */
	at: number;
	asks: { id: string; text: string }[];
	next: "author" | "kept";
	/** `posting`: no answer recorded; in doubt unless it runs here. */
	state: "posting" | "posted" | "failed";
	/** GitHub's node id for the review. */
	review?: string;
	url?: string;
	/** When its review was first recorded (ms): GitHub had it by then. */
	postedAt?: number;
	/** Posted, with steps after it left: the latest record of its review says. */
	unfinished?: true;
	error?: string;
}

/**
 * What stands of the reviewer's on a target: a field's hand value, or (with
 * `field: "presence"`) that they removed the item. An evidence item keeps
 * its id when the agent moves it to the other side, and the edit follows
 * the id: match evidence by id, not by `kind`.
 */
export interface HandEdit {
	target: Target;
	field: SuggestionField;
	value?: string | Score;
	removed?: true;
	/** The reviewer wrote this ask: no analysis can hold it. */
	added?: true;
	/** The agent's values the reviewer dismissed here (`true`: the add-back). */
	dismissed?: (string | Score | true)[];
}

/** A Send Back that counts as sent, and what it sent. */
export interface SentBack {
	/** When it was chosen (ms). */
	at: number;
	head: string;
	/** Its review on GitHub; none where nothing was posted. */
	url?: string;
	asks: { id: string; text: string }[];
}

export interface TriageFold {
	/** The latest path chosen, also when its post failed (its error shows). */
	path: TriageView["path"];
	/** What that path posted, or was to; null where it posts nothing. */
	latestPost: StoredPost | null;
	landing: Landing;
	/** The latest analysis for `head`, else the latest of another head, with the reviewer's edits. */
	shown(
		head: string,
		base: string,
	): Pick<TriageView, "analysis" | "asks" | "sentBack" | "unfinished">;
	/**
	 * The latest Send Back that posted, or that has no post at all: a
	 * preset's, which sent the asks the page showed by then.
	 */
	sent(): SentBack | null;
	/**
	 * The newest request, of whatever head, with no analysis stored after it:
	 * one stored for a push that came meanwhile answers it too.
	 */
	asked: { id: string; head: string; thread: string; message: string } | null;
	/** When the newest request or analysis was stored (ms); 0 with none. */
	askedAt: number;
	/** Every head with a request, whoever's, or an analysis. */
	heads: ReadonlySet<string>;
	/** Raw, for the writers: every analysis by its id, oldest first. */
	analyses: ReadonlyMap<string, StoredAnalysis>;
	/** Every post by its client id, oldest first. */
	posts: ReadonlyMap<string, StoredPost>;
	/** Every evidence and ask id ever minted, the reviewer's own asks' too. */
	minted: ReadonlySet<string>;
	/** What stands of the reviewer's edits: the same for every head (an edit holds on all). */
	handEdits(head: string, base: string): HandEdit[];
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Events in the order they apply: by `(ts, id)`, then by JSON text where
 * two different events share both; the first of each id is kept. Events of
 * other refs' types are dropped before the ids are compared, so one forged
 * into this ref with a triage event's id can't take its place. The text
 * leaves `details` out: the fold never reads it, and nested deep enough it
 * would throw, one bad event then hiding every other.
 */
function ordered(events: readonly CrbEvent[]): TriageEvent[] {
	const keyed = events
		.filter(isTriageEvent)
		.map((e) => ({ e, json: JSON.stringify({ ...e, details: undefined }) }));
	keyed.sort(
		(a, b) =>
			a.e.ts - b.e.ts || compare(a.e.id, b.e.id) || compare(a.json, b.json),
	);
	const seen = new Set<string>();
	const out: TriageEvent[] = [];
	for (const { e } of keyed) {
		if (seen.has(e.id)) continue;
		seen.add(e.id);
		out.push(e);
	}
	return out;
}

const storedOf = (e: EventOf<"triage-set">): StoredAnalysis => ({
	id: e.id,
	at: e.ts,
	agent: identityView(e.agent),
	head: e.head,
	base: e.base,
	...(e.request !== undefined ? { request: e.request } : {}),
	summary: e.summary,
	dimensions: e.dimensions,
	value: e.value,
	safety: e.safety,
	asks: e.asks,
	recommendation: e.recommendation,
	...(e.suggestions ? { suggestions: e.suggestions } : {}),
	...(e.previousAsks ? { previousAsks: e.previousAsks } : {}),
});

const iso = (ms: number) => new Date(ms).toISOString();

/** Something with its place in the fold's order. */
type Placed<T> = T & { order: number };

/** Everything the reviewer did to one target, in order. */
interface Log {
	/** As the newest edit names it. */
	target: Target;
	/** Per field: the hand value set, or null where it went back to the agent. */
	fields: Map<TargetField, Placed<{ value: string | Score | null }>[]>;
	/** Removed or back, with the analysis on screen then. */
	presence: Placed<{ removed: boolean; analysis: string | null }>[];
	dismissed: Map<SuggestionField, Placed<{ value: string | Score | true }>[]>;
	/** Per field: the values accepted, each from one analysis. */
	accepted: Map<SuggestionField, { value: string | Score; analysis: string }[]>;
	/** The newest `triage-edit`, with the analysis on screen then. */
	last: Placed<{ analysis: string | null }> | null;
	/** The text the reviewer added the ask with, where they wrote it. */
	added: string | null;
}

/** An edit follows an item's id: evidence is one thing on whichever side it is. */
const keyOf = (t: Target): string =>
	t.kind === "summary"
		? "summary"
		: `${t.kind === "value" || t.kind === "safety" ? "evidence" : t.kind}:${t.id}`;

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

/** The targets' logs, in the order each was first touched. */
function logsOf(
	events: readonly TriageEvent[],
	analyses: ReadonlyMap<string, unknown>,
): Map<string, Log> {
	const logs = new Map<string, Log>();
	const logOf = (target: Target): Log => {
		const key = keyOf(target);
		let log = logs.get(key);
		if (!log) {
			log = {
				target,
				fields: new Map(),
				presence: [],
				dismissed: new Map(),
				accepted: new Map(),
				last: null,
				added: null,
			};
			logs.set(key, log);
		}
		return log;
	};
	for (const [order, e] of events.entries()) {
		if (e.type === "triage-edit") {
			const { analysis, field, value } = e;
			const log = logOf(e.target);
			log.target = e.target;
			log.last = { order, analysis };
			if (e.removed || e.restored) {
				const removed = e.removed === true;
				log.presence.push({ order, removed, analysis });
			} else if (field) {
				pushTo(log.fields, field, { order, value: value ?? null });
				if (e.added && log.added === null) log.added = String(value);
			}
		} else if (e.type === "triage-suggestion") {
			// A decision on an analysis the ref doesn't hold decides nothing.
			if (!analyses.has(e.analysis)) continue;
			const { field, value, analysis } = e;
			const log = logOf(e.target);
			if (e.decision === "dismissed") {
				pushTo(log.dismissed, field, { order, value });
			} else if (field === "presence") {
				log.presence.push({ order, removed: false, analysis });
			} else {
				pushTo(log.fields, field, { order, value: null });
				if (value !== true) pushTo(log.accepted, field, { value, analysis });
			}
		}
	}
	return logs;
}

/** The hand value of a field that stands (before `before`); null when it is the agent's. */
const handOf = (
	log: Log | undefined,
	field: TargetField,
	before = Number.POSITIVE_INFINITY,
): string | Score | null =>
	log?.fields.get(field)?.findLast((v) => v.order < before)?.value ?? null;

const removalOf = (log: Log | undefined) => {
	const last = log?.presence.at(-1);
	return last?.removed ? last : null;
};

/** A dismissed add-back stays dismissed until the reviewer edits the item. */
const addBackDismissed = (log: Log): boolean =>
	(log.dismissed.get("presence")?.at(-1)?.order ?? -1) >
	(log.last?.order ?? -1);

const edited = (log: Log): boolean =>
	[...log.fields.keys()].some((f) => handOf(log, f) !== null);

/** The posts by client id, each settled by what was recorded of it. */
function postsOf(events: readonly TriageEvent[]): Map<string, StoredPost> {
	const paths = new Map<string, Placed<{ e: EventOf<"triage-path"> }>>();
	const answers = new Map<string, Placed<{ e: EventOf<"triage-posted"> }>[]>();
	for (const [order, e] of events.entries()) {
		if (e.type === "triage-path" && e.post) {
			paths.set(e.post.clientId, { order, e });
		} else if (e.type === "triage-posted") {
			pushTo(answers, e.clientId, { order, e });
		}
	}
	const posts = new Map<string, StoredPost>();
	for (const [clientId, { order, e }] of paths) {
		if (!e.post) continue;
		const all = answers.get(clientId) ?? [];
		// Once GitHub took it, it is posted, whatever failure was recorded;
		// a failure is of the try before it, never of one sent again since.
		const taken = all.filter((a) => a.e.review !== undefined);
		const ok = taken.at(-1)?.e;
		const no = all.findLast((a) => a.order > order)?.e;
		posts.set(clientId, {
			clientId,
			path: e.path,
			head: e.head,
			at: e.ts,
			asks: e.post.asks,
			next: e.post.next,
			...(ok
				? {
						state: "posted" as const,
						review: ok.review,
						postedAt: taken[0]?.e.ts,
						...(ok.url !== undefined ? { url: ok.url } : {}),
						...(ok.unfinished ? { unfinished: true as const } : {}),
					}
				: no
					? { state: "failed" as const, error: no.failed }
					: { state: "posting" as const }),
		} as StoredPost);
	}
	return posts;
}

/** A field as shown, and what the agent now says of it. */
function shownField<T extends string | Score>(
	log: Log | undefined,
	target: Target,
	field: TargetField,
	/** What stands without a hand value: the agent's, or an older one's. */
	base: T,
	/** The analysis shown's own value and reasons; none for an item it leaves out. */
	now?: {
		/** The analysis's id. */
		id: string;
		value: T;
		why: (target: Target, field: string) => string | undefined;
	},
): Shown<T> {
	const hand = handOf(log, field) as T | null;
	if (hand === null) return { value: base, by: "ai" };
	const shown: Shown<T> = { value: hand, by: "human" };
	if (!now) return shown;
	shown.agent = now.value;
	const same = (other: string | Score | true) =>
		other !== true &&
		cleanValue(target, field, other) === cleanValue(target, field, now.value);
	const why = now.why(target, field);
	// Decided already: dismissed, from any analysis, or accepted from this one
	// and edited over since.
	const decided =
		log?.dismissed.get(field)?.some((d) => same(d.value)) ||
		log?.accepted
			.get(field)
			?.some((d) => d.analysis === now.id && same(d.value));
	if (why !== undefined && !same(hand) && !decided) {
		shown.suggestion = { value: now.value, why };
	}
	return shown;
}

export const foldTriage = (events: readonly CrbEvent[]): TriageFold =>
	foldOrdered(ordered(events));

function foldOrdered(all: readonly TriageEvent[]): TriageFold & {
	/** The asks the page shows on `head`, as a press sends them. */
	asksOn(head: string): SentBack["asks"];
} {
	const sets: Placed<StoredAnalysis>[] = [];
	const minted = new Set<string>();
	for (const [order, e] of all.entries()) {
		if (e.type === "triage-set") {
			sets.push({ ...storedOf(e), order });
			for (const x of [...e.value, ...e.safety, ...e.asks]) minted.add(x.id);
		} else if (e.type === "triage-edit" && e.added && "id" in e.target) {
			minted.add(e.target.id);
		}
	}
	const byId = new Map(sets.map((s) => [s.id, s]));
	const logs = logsOf(all, byId);
	const posts = postsOf(all);

	const paths = all.filter((e) => e.type === "triage-path");
	const postOf = (e: EventOf<"triage-path">) =>
		e.post ? posts.get(e.post.clientId) : undefined;
	const latest = paths.at(-1);
	const latestPost = latest && postOf(latest);
	const path: TriageView["path"] = latest
		? {
				path: latest.path,
				head: latest.head,
				at: iso(latest.ts),
				...(latestPost
					? {
							post: {
								state: latestPost.state,
								clientId: latestPost.clientId,
								...(latestPost.url !== undefined
									? { url: latestPost.url }
									: {}),
								...(latestPost.unfinished ? { unfinished: true as const } : {}),
								...(latestPost.error !== undefined
									? { error: latestPost.error }
									: {}),
							},
						}
					: {}),
			}
		: null;
	const landing = landingAfter(
		paths.findLast((e) => postOf(e)?.state !== "failed")?.path ?? null,
	);

	/** The analysis an edit was made on: the one it names, else the latest before it. */
	const orderOn = (at: Placed<{ analysis: string | null }>): number =>
		(at.analysis !== null ? byId.get(at.analysis)?.order : undefined) ??
		at.order;

	/**
	 * An item the analysis shown leaves out, as its newest edit found it: from
	 * the analysis that edit names, or, where that one leaves it out too (it
	 * was only kept there), the latest one before that held it.
	 */
	const kept = <T>(
		log: Log,
		find: (a: StoredAnalysis) => T | undefined,
	): T | undefined => {
		const on = log.last ? orderOn(log.last) : Number.POSITIVE_INFINITY;
		const holding = (list: typeof sets) => {
			const s = list.findLast((x) => find(x) !== undefined);
			return s && find(s);
		};
		return holding(sets.filter((s) => s.order <= on)) ?? holding(sets);
	};

	const shownOn = (head: string, base: string) => {
		const a = sets.findLast((s) => s.head === head) ?? sets.at(-1);
		const why = (target: Target, field: string) =>
			a?.suggestions?.find(
				(s) => s.field === field && keyOf(s.target) === keyOf(target),
			)?.why;

		/** What the analysis shown says of a field, for shownField. */
		const says = <T>(value: T) => a && { id: a.id, value, why };

		/**
		 * Whether an item of the analysis shown is on the page: yes, no, or only
		 * as the suggestion to add it back: when a later analysis than the one
		 * it was removed on includes it again, with its reason.
		 */
		const presence = (
			log: Log | undefined,
			target: Target,
		): { addBack?: { why: string } } | null => {
			const removal = removalOf(log);
			if (!log || !removal) return {};
			const reason = why(target, "presence");
			const again = a !== undefined && a.order > orderOn(removal);
			return again && reason !== undefined && !addBackDismissed(log)
				? { addBack: { why: reason } }
				: null;
		};
		/** The targets of a kind the reviewer edited that `ids` leaves out, none removed. */
		const left = (kind: string, ids: ReadonlySet<string>) =>
			[...logs.values()].flatMap((log) =>
				"id" in log.target &&
				keyOf(log.target) === `${kind}:${log.target.id}` &&
				!ids.has(log.target.id) &&
				!removalOf(log) &&
				log.added === null &&
				edited(log)
					? [{ log, id: log.target.id }]
					: [],
			);

		// Asks: the agent's, those it left out, then the reviewer's own.
		const asks: ShownAsk[] = [];
		const askOf = (k: Ask, now: boolean): ShownAsk | null => {
			const target: Target = { kind: "ask", id: k.id };
			const log = logs.get(keyOf(target));
			const here = now ? presence(log, target) : {};
			if (!here) return null;
			// An older ask's dimension may be gone from the analysis shown.
			const lowers = a?.dimensions.find((d) => d.id === k.dimension)?.id;
			return {
				id: k.id,
				text: shownField(
					log,
					target,
					"text",
					k.text,
					now ? says(k.text) : undefined,
				),
				...(k.why !== undefined ? { why: k.why } : {}),
				...(lowers !== undefined ? { dimension: lowers } : {}),
				...(now ? {} : { older: true as const }),
				...here,
			};
		};
		for (const k of a?.asks ?? []) {
			const s = askOf(k, true);
			if (s) asks.push(s);
		}
		const askIds = new Set((a?.asks ?? []).map((k) => k.id));
		for (const { log, id } of left("ask", askIds)) {
			// Its analysis gone from the ref: the reviewer's text still shows.
			const k = kept(log, (s) => s.asks.find((x) => x.id === id)) ?? {
				id,
				text: "",
			};
			const s = askOf(k, false);
			if (s) asks.push(s);
		}
		for (const log of logs.values()) {
			const { target, added } = log;
			if (added === null || !("id" in target) || askIds.has(target.id)) {
				continue;
			}
			if (removalOf(log)) continue;
			const value = String(handOf(log, "text") ?? added);
			asks.push({ id: target.id, text: { value, by: "human" }, added: true });
		}

		const analysisShown = (
			a: Placed<StoredAnalysis>,
			older: boolean,
		): ShownAnalysis => {
			// The previous push's analysis, and the first one after it: until
			// then the page showed that one, with the edits made so far.
			const before = sets.findLast(
				(s) => s.order < a.order && s.head !== a.head,
			);
			const until = before && sets.find((s) => s.order > before.order)?.order;
			const dimensionOf = (d: Dimension, now: boolean): ShownDimension => {
				const target: Target = { kind: "dimension", id: d.id };
				const log = logs.get(keyOf(target));
				const field = <T extends string | Score>(f: TargetField, value: T) =>
					shownField(log, target, f, value, now ? says(value) : undefined);
				const score = field<Score>("score", d.score);
				const was = (handOf(log, "score", until) ??
					before?.dimensions.find((x) => x.id === d.id)?.score) as
					| Score
					| undefined;
				return {
					id: d.id,
					name: d.name,
					question: d.question,
					...(d.examples ? { examples: d.examples } : {}),
					score,
					headline: field("headline", d.headline),
					details: field("details", d.details),
					...(before && was !== undefined && was !== score.value
						? { was }
						: {}),
					...(now ? {} : { older: true as const }),
				};
			};
			const evidenceOf = (
				e: Evidence,
				kind: "value" | "safety",
				now: boolean,
			): ShownEvidence | null => {
				const target: Target = { kind, id: e.id };
				const log = logs.get(keyOf(target));
				const here = now ? presence(log, target) : {};
				if (!here) return null;
				const field = (f: TargetField, value: string) =>
					shownField(log, target, f, value, now ? says(value) : undefined);
				return {
					id: e.id,
					title: field("title", e.title),
					details: field("details", e.details),
					sources: e.sources,
					...(now ? {} : { older: true as const }),
					...here,
				};
			};

			const dimensions = a.dimensions.map((d) => dimensionOf(d, true));
			const names = new Set(a.dimensions.map((d) => d.id));
			for (const { log, id } of left("dimension", names)) {
				const d = kept(log, (s) => s.dimensions.find((x) => x.id === id));
				if (d) dimensions.push(dimensionOf(d, false));
			}
			const sides = {
				value: a.value.flatMap((e) => evidenceOf(e, "value", true) ?? []),
				safety: a.safety.flatMap((e) => evidenceOf(e, "safety", true) ?? []),
			};
			const items = new Set([...a.value, ...a.safety].map((e) => e.id));
			for (const { log, id } of left("evidence", items)) {
				const found = kept(log, (s) => {
					for (const kind of ["value", "safety"] as const) {
						const e = s[kind].find((x) => x.id === id);
						if (e) return { kind, e };
					}
					return undefined;
				});
				const s = found && evidenceOf(found.e, found.kind, false);
				if (s) sides[found.kind].push(s);
			}
			const summary: Target = { kind: "summary" };
			return {
				id: a.id,
				head: a.head,
				base: a.base,
				at: iso(a.at),
				agent: { name: a.agent.name, version: a.agent.version },
				patchset: null,
				older,
				summary: shownField(
					logs.get(keyOf(summary)),
					summary,
					"text",
					a.summary,
					says(a.summary),
				),
				dimensions,
				...sides,
				recommendation: a.recommendation,
			};
		};

		return {
			a,
			analysis: a ? analysisShown(a, a.head !== head || a.base !== base) : null,
			asks,
		};
	};

	const shown: TriageFold["shown"] = (head, base) => {
		const { a, analysis, asks } = shownOn(head, base);
		return {
			analysis,
			asks,
			sentBack: sentBack(head, a),
			...([...posts.values()].some((p) => p.unfinished && p.head === head)
				? { unfinished: true as const }
				: {}),
		};
	};

	const asksOn = (head: string): SentBack["asks"] =>
		shownOn(head, "").asks.flatMap(({ id, text, addBack }) =>
			addBack ? [] : [{ id, text: text.value }],
		);

	const sent = (): Placed<SentBack> | null => {
		const order = all.findLastIndex(
			(e) =>
				e.type === "triage-path" &&
				e.path === "send-back" &&
				(!e.post || postOf(e)?.state === "posted"),
		);
		const e = all[order];
		if (e?.type !== "triage-path") return null;
		const { ts: at, head } = e;
		const post = postOf(e);
		if (!post) {
			const asks = foldOrdered(all.slice(0, order)).asksOn(head);
			return { order, at, head, asks };
		}
		const { url, asks } = post;
		return { order, at, head, ...(url !== undefined ? { url } : {}), asks };
	};

	const sentBack = (
		head: string,
		a: Placed<StoredAnalysis> | undefined,
	): TriageView["sentBack"] => {
		const last = sent();
		if (!last || last.head === head) return null;
		// Asks keep their ids between Send Backs: only an analysis of a push
		// after this one speaks of it.
		const told =
			a && a.order > last.order && a.head !== last.head
				? a.previousAsks
				: undefined;
		return {
			at: iso(last.at),
			head: last.head,
			...(last.url !== undefined ? { url: last.url } : {}),
			asks: last.asks.map(({ id, text }) => {
				const p = told?.find((x) => x.ask === id);
				return {
					id,
					text,
					...(p ? { status: p.status, why: p.why, sources: p.sources } : {}),
				};
			}),
		};
	};

	const lastAsked = all.findLast((e) => e.type === "triage-requested");
	const lastSet = sets.at(-1);

	return {
		path,
		latestPost: latestPost ?? null,
		landing,
		shown,
		asksOn,
		sent: () => {
			const last = sent();
			if (!last) return null;
			const { order: _, ...rest } = last;
			return rest;
		},
		asked:
			lastAsked && (lastSet?.order ?? -1) < all.indexOf(lastAsked)
				? {
						id: lastAsked.id,
						head: lastAsked.head,
						thread: lastAsked.thread,
						message: lastAsked.message,
					}
				: null,
		askedAt: Math.max(lastAsked?.ts ?? 0, lastSet?.at ?? 0),
		heads: new Set(
			all.flatMap((e) =>
				e.type === "triage-requested" || e.type === "triage-set"
					? [e.head]
					: [],
			),
		),
		analyses: new Map(sets.map(({ order: _, ...a }) => [a.id, a] as const)),
		posts,
		minted,
		handEdits: () => [...logs.values()].flatMap(handEditsOf),
	};
}

function handEditsOf(log: Log): HandEdit[] {
	const { target } = log;
	const mine = log.added !== null;
	const removed = removalOf(log) !== null;
	// Their own ask, taken back: nothing an analysis could hold.
	if (mine && removed) return [];
	const out: HandEdit[] = [];
	if (removed) {
		out.push({
			target,
			field: "presence",
			removed: true,
			...(addBackDismissed(log) ? { dismissed: [true as const] } : {}),
		});
	}
	// A removed item's hand values stand too: they show once it is back.
	for (const field of log.fields.keys()) {
		const value =
			handOf(log, field) ?? (mine && field === "text" ? log.added : null);
		if (value === null) continue;
		const dismissed = log.dismissed.get(field)?.map((d) => d.value);
		out.push({
			target,
			field,
			value,
			...(mine ? { added: true as const } : {}),
			...(dismissed ? { dismissed } : {}),
		});
	}
	return out;
}

/**
 * The triage of a review that writes, from its ref alone: the same
 * whatever the review's head is, while nothing was analyzed, asked for or
 * sent back. Null once something was: only the head says whether that
 * analysis is of an older push. Null too while a post is in doubt: only
 * the review, once open, can look for it on GitHub; and with one whose
 * steps are left, which only its own head says.
 */
export function headlessView(
	rev: string,
	events: readonly CrbEvent[],
): TriageView | null {
	const fold = foldTriage(events);
	const { landing, path, analyses, posts } = fold;
	if (
		analyses.size > 0 ||
		fold.sent() !== null ||
		events.some((e) => e.type === "triage-requested") ||
		[...posts.values()].some(
			(p) => p.path === "send-back" || p.state === "posting" || p.unfinished,
		)
	) {
		return null;
	}
	const { asks } = fold.shown("", "");
	return { ...emptyTriage(landing), rev, path, writable: true, asks };
}
