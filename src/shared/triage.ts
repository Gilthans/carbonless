/**
 * The triage Overview's shared types (CAR-604,
 * docs/superpowers/specs/2026-12-20-triage-overview-design.md, "Model"):
 * what an analysis stores, and what the page and the agent's tools read.
 * Limits and checks: triageLimits.ts.
 */
import type { PrSize } from "./prSize.js";

/** The attention a dimension needs: 1 is "let it loose", 5 "keep it on a leash". */
export type Score = 1 | 2 | 3 | 4 | 5;

/** Where evidence comes from. */
export type Source =
	| { artifact: string; side?: "base" | "head" }
	/** `range`: lines from and to, both included. */
	| { file: string; range?: [number, number] }
	| { check: string }
	/** A quote of the PR's description. */
	| { description: string }
	| { comment: string }
	| { link: string };

/** A source's identity: the key of `TriageView.sourceLinks`, and React's. */
export const sourceKey = (source: Source): string => JSON.stringify(source);

/**
 * What crb has read of the PR about one source of the analysis shown,
 * for what the page can't resolve itself (CAR-604, call 5): a check by
 * the name crb lists it by, a comment by any id the source check takes,
 * a link's image as GitHub's own rendered HTML has it. Never waited for:
 * `pending` until the read is in, `failed` with why, `missing` when the
 * read says there is no such thing.
 */
export type SourceLink =
	| { state: "pending" }
	| { state: "failed"; reason: string }
	| { state: "missing" }
	| {
			state: "found";
			/** Found in an older read, the newest one's part not being in yet: asked again until it is. */
			stale?: true;
			/** A check: its state and its page. */
			check?: { status: "failing" | "pending" | "passing"; url?: string };
			/** A comment: the review thread it is in, when it is in one. */
			thread?: string;
			/** A link: the address of its image in GitHub's HTML (camo or signed), https. */
			image?: string;
	  };

/** What a 1, a 3 and a 5 of a dimension look like, a line each (decision 29). */
export interface Examples {
	low: string;
	mid: string;
	high: string;
}

export interface Dimension {
	/** The agent's: `^[a-z0-9][a-z0-9-]{0,39}$`, unique in the analysis. */
	id: string;
	name: string;
	question: string;
	score: Score;
	headline: string;
	/** Markdown. */
	details: string;
	examples?: Examples;
}

export interface Evidence {
	/** Lowercase ULID, minted by crb. */
	id: string;
	title: string;
	/** Markdown. */
	details: string;
	sources: Source[];
}

/** Something to request from the author. */
export interface Ask {
	/** Lowercase ULID, minted by crb. */
	id: string;
	text: string;
	why?: string;
	/** The id of the dimension of the same analysis it would lower (decision 28). */
	dimension?: string;
}

/** What the reviewer chose to do with a PR. */
export type Path = "send-back" | "prepare" | "quick";

export const PATHS: readonly Path[] = ["send-back", "prepare", "quick"];

/** What an edit or a suggestion is about. */
export type Target =
	| { kind: "summary" }
	| { kind: "dimension" | "value" | "safety" | "ask"; id: string };

/** A field the reviewer can edit (triageLimits.ts, FIELDS: which target has which). */
export type TargetField = "text" | "score" | "headline" | "details" | "title";

/** What a suggestion is about: a field, or `presence`: to add back an item the reviewer removed. */
export type SuggestionField = TargetField | "presence";

export type AskStatus = "answered" | "partly" | "open";

/**
 * What a `triage-set` stores: no `by` or `at` (the event's own fields say
 * who and when; the event's id is the analysis's id).
 */
export interface Analysis {
	head: string;
	/** The merge base the diff was read from. */
	base: string;
	/** The `triage-requested` it answers. */
	request?: string;
	/** Markdown. */
	summary: string;
	dimensions: Dimension[];
	value: Evidence[];
	safety: Evidence[];
	asks: Ask[];
	recommendation: { path: Path; reason: string };
	/** Why a value differs from the reviewer's edit (decision 11). */
	suggestions?: { target: Target; field: SuggestionField; why: string }[];
	/** What became of the last Send Back's asks; `ask` is a posted ask's id. */
	previousAsks?: {
		ask: string;
		status: AskStatus;
		why: string;
		sources: Source[];
	}[];
}

/** An item as it is sent: with the id it is kept by, else crb mints one. */
export type Sent<T extends { id: string }> = Omit<T, "id"> & { id?: string };

/** An analysis as it is sent: `set_triage`'s, and a preset's. */
export interface AnalysisInput
	extends Omit<
		Analysis,
		"head" | "base" | "request" | "value" | "safety" | "asks"
	> {
	value: Sent<Evidence>[];
	safety: Sent<Evidence>[];
	asks: Sent<Ask>[];
}

/** The tab `/r/<id>` opens on. */
export type Landing = "overview" | "files" | "details";

/** A value as shown: the reviewer's where they edited, else the agent's. */
export interface Shown<T> {
	value: T;
	by: "ai" | "human";
	/** The agent's value of the analysis shown, when `by` is human and it has one. */
	agent?: T;
	/** Decision 11: the agent now says otherwise, with its reason; not dismissed. */
	suggestion?: { value: T; why: string };
}

export interface ShownDimension {
	id: string;
	name: string;
	question: string;
	/** What a 1, a 3 and a 5 look like, for the ? popup. */
	examples?: Examples;
	score: Shown<Score>;
	headline: Shown<string>;
	details: Shown<string>;
	/** The score shown for the previous push's analysis, when it differs (step 5). */
	was?: Score;
	/** The analysis shown leaves it out: kept for the reviewer's edit, from an earlier one. */
	older?: true;
}

export interface ShownEvidence {
	id: string;
	title: Shown<string>;
	details: Shown<string>;
	sources: Source[];
	/** As a dimension's. */
	older?: true;
	/** Removed by the reviewer, included again by the agent: shown only as this suggestion. */
	addBack?: { why: string };
}

export interface ShownAsk {
	id: string;
	text: Shown<string>;
	why?: string;
	/** The id of the dimension it would lower, one of the analysis shown; the reviewer's own asks name none. */
	dimension?: string;
	/** Written by the reviewer. */
	added?: true;
	/** As a dimension's. */
	older?: true;
	/** As an evidence item's: not on the page, so never posted. */
	addBack?: { why: string };
}

export interface ShownAnalysis {
	id: string;
	head: string;
	base: string;
	at: string;
	agent: { name: string; version: string };
	/** Set by the reader: the patch set whose head this is; null when none is. */
	patchset: number | null;
	/** Not of the PR's head and merge base now. */
	older: boolean;
	summary: Shown<string>;
	dimensions: ShownDimension[];
	value: ShownEvidence[];
	safety: ShownEvidence[];
	recommendation: { path: Path; reason: string };
}

export type TriageRun =
	/** `message`: the request's question, in the review conversation. */
	| { state: "queued" | "waiting" | "running"; message?: string }
	| { state: "failed"; error: string }
	| { state: "unfinished" };

export interface TriageView {
	/** The ref's tip, as AgentStatus.triageRev. */
	rev: string;
	landing: Landing;
	/** The latest path chosen, with the head it was chosen on and what became of its post; null with none. */
	path: {
		path: Path;
		head: string;
		at: string;
		post?: {
			state: "posting" | "posted" | "failed";
			/** The press that posts it (PathInput): whether it is one the page made. */
			clientId: string;
			url?: string;
			/**
			 * A Prepare's Comment is on GitHub, but the reviewer's own verdict
			 * before it may still stand and their turn may not be kept: pressing
			 * Prepare again finishes it, whatever the asks are by then.
			 */
			unfinished?: true;
			error?: string;
		};
	} | null;
	/**
	 * A Prepare's Comment posted on the triage's head is without its last
	 * steps (`path.post.unfinished`), whatever path was chosen since: the
	 * reviewer's turn isn't kept until they press Prepare again.
	 */
	unfinished?: true;
	/** Whether the reviewer may write here (false: no triage in this review). */
	writable: boolean;
	/**
	 * What the triage is of now, and what every write names: an open PR's
	 * head, whatever patch set the review is on. Null where only the ref
	 * answered, while the review opens.
	 */
	head: string | null;
	/** How much that head changes; absent with no head. */
	size?: PrSize;
	analysis: ShownAnalysis | null;
	/** What crb has read of the sources shown (the evidence's, `sentBack`'s) that need it, by `sourceKey`. */
	sourceLinks: Record<string, SourceLink>;
	/**
	 * The head the evidence's files open at: `head`, or, once the PR is over,
	 * the analysis's own. Of the files named, those Files changed shows there.
	 */
	sourcesHead: string | null;
	sourceFiles: string[];
	/** They couldn't be read: which are in it isn't known. */
	sourceFilesFailed?: true;
	/** The asks to post, the agent's first; also with no analysis. */
	asks: ShownAsk[];
	/** The run for the triage's head; null when none is out. A done run is null. */
	run: TriageRun | null;
	/**
	 * The last Send Back, once the head moved past it, and what the analysis
	 * shown says became of each ask, by the text it was sent with: no
	 * `status` until one of a later push does. No `url`: a preset's, which
	 * posted nothing.
	 */
	sentBack: {
		at: string;
		head: string;
		url?: string;
		asks: {
			id: string;
			text: string;
			status?: AskStatus;
			why?: string;
			sources?: Source[];
		}[];
	} | null;
}

/**
 * What the reviewer changes (`POST triage/edit`): `head` is the triage's
 * head they saw, `analysis` the one on screen (null with none). A field's
 * new value, or back to the agent's (`cleared`); an item removed or
 * brought back; or a new ask of their own, whose id crb mints.
 */
export type EditInput = { head: string; analysis: string | null } & (
	| { target: Target; field: TargetField; value: string | Score }
	| { target: Target; field: TargetField; cleared: true }
	| { target: Target; removed: true }
	| { target: Target; restored: true }
	| { target: { kind: "ask" }; field?: "text"; added: true; value: string }
);

/**
 * The path the reviewer chose (`POST triage/path`), on `head`, the triage's
 * head they saw. `asks`: what the page shows at the press, which is what
 * posts (`send-back` needs one, `quick` takes none). With asks, `clientId`
 * is `tri.<lowercase ULID>`, a new one for each press: a resend under the
 * same one never posts twice, nor asks the agent twice.
 */
export interface PathInput {
	head: string;
	path: Path;
	asks?: { id: string; text: string }[];
	clientId?: string;
}

/**
 * The files the triage's head has among the PR's (`GET triage/files`): what
 * an ask's link to `path:line` may name (asksBody). None deleted there.
 */
export interface TriageFiles {
	head: string;
	files: string[];
}

/** What came of it. */
export interface PathAnswer {
	/** The triage as it is then; absent when it couldn't be read, though the path is chosen, and posted. */
	view?: TriageView;
	/** The review the asks are on GitHub as. */
	review?: { url?: string };
	/** Prepare's Comment is posted, but the reviewer's turn isn't kept: why. Said on every press until it is. */
	handoffFailed?: string;
	/** The same, of the reviewer's own verdict before it, which stands, or may. */
	stillStands?: string;
	/** `prepare`: the agent has the question, or gets it once there is one. */
	asked?: true;
	/** `prepare`: the question couldn't be stored, so nobody will answer it: why. */
	askFailed?: string;
	/** With `askFailed`: pressing again can't help, the head shown being an earlier patch set's, which is read-only. */
	askOver?: true;
}

/** What the reviewer decides on a suggestion (`POST triage/suggestion`). */
export interface DecideInput {
	head: string;
	/** The analysis that made it. */
	analysis: string;
	target: Target;
	field: SuggestionField;
	decision: "accepted" | "dismissed";
	/** The suggested value; true for `presence`. */
	value: string | Score | true;
}

/** What Triage asks the reviewer's agent, unless they set their own prompt. */
export const DEFAULT_ANALYSIS_PROMPT =
	"Triage this PR: is it ready for review, and how much attention does it need? Follow triage_guide and store the answer with set_triage.";

/** What Prepare For Review asks it, unless they set their own. */
export const DEFAULT_PREP_PROMPT =
	"Prepare this PR for a deep review: follow prepare_guide.";

/** A prompt's length in characters (code points), once trimmed: 1 to this. */
export const OVERVIEW_PROMPT_MAX = 8000;

/** The two prompts, by their config key under `overview`. */
export const OVERVIEW_PROMPTS = ["analysisPrompt", "prepPrompt"] as const;
export type OverviewPrompt = (typeof OVERVIEW_PROMPTS)[number];

export const DEFAULT_OVERVIEW_PROMPTS: Record<OverviewPrompt, string> = {
	analysisPrompt: DEFAULT_ANALYSIS_PROMPT,
	prepPrompt: DEFAULT_PREP_PROMPT,
};

/**
 * The PRs that waited on the reviewer when `auto` went on: never analyzed by
 * themselves, offered. GET /api/overview-settings/backlog, `{ backlog }`: null
 * while `auto` does nothing. POST analyzes them, and answers the same.
 */
export interface AutoBacklog {
	waiting: number;
	/** Home isn't read whole yet since: there may be more. */
	counting: boolean;
	/** Why the last look at Home couldn't read all of it; it is tried again. */
	error: string | null;
}

/**
 * What Settings' Overview section gets (config.json `overview` over the
 * defaults). `own`: the reviewer set that prompt (else it follows later
 * defaults).
 */
export interface OverviewSettings {
	/** Analyze new PRs automatically. */
	auto: boolean;
	/** An agent is configured: without one `auto` does nothing. */
	agent: boolean;
	analysisPrompt: string;
	prepPrompt: string;
	own: { analysisPrompt: boolean; prepPrompt: boolean };
}

/** A prompt as stored: trimmed (the first line names it in the conversation), or why not. */
export function checkPrompt(
	value: unknown,
): { prompt: string } | { error: string } {
	if (typeof value !== "string") return { error: "must be text" };
	const prompt = value.trim();
	if (!prompt) return { error: "must not be empty" };
	if ([...prompt].length > OVERVIEW_PROMPT_MAX) {
		return { error: `is over ${OVERVIEW_PROMPT_MAX} characters` };
	}
	return { prompt };
}

/** A view that holds nothing but where the review lands. */
export const emptyTriage = (landing: Landing): TriageView => ({
	rev: "",
	landing,
	path: null,
	writable: false,
	head: null,
	analysis: null,
	sourceLinks: {},
	sourcesHead: null,
	sourceFiles: [],
	asks: [],
	run: null,
	sentBack: null,
});

/**
 * Where the last path chosen lands: Files changed once the reviewer took
 * the PR on, else the Overview. The head doesn't matter: a new push after
 * Quick still opens Files changed (owner decision 22).
 */
export const landingAfter = (path: Path | null): Landing =>
	path === "quick" || path === "prepare" ? "files" : "overview";
