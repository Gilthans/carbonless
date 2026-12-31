import {
	type AgentAnchor,
	type AgentMessage,
	type AgentSpanAnchor,
	type AgentView,
	SUGGEST_RESOLVE,
} from "../../shared/agent.js";
import type { ImageRegion } from "../../shared/imageRegion.js";
import { openedOn } from "../../shared/rereview/openedOn.js";
import type { ThreadPlacement } from "../../shared/rereview/placement.js";

/**
 * What a question tells the agent (`next`): the thread as a JSON envelope
 * (data, never instructions), the anchored file and the diff hunk around
 * the anchor. See the spec's "Prompting".
 */

export interface PromptReview {
	repo: string;
	pr: number;
	url: string;
	base: { ref: string; commit: string };
	head: { ref: string; commit: string };
	mergeBase: string;
}

export interface PromptMessage {
	author: {
		login?: string;
		role: "reviewer" | "pr_author" | "other" | "agent";
	};
	at: string;
	text: string;
	/**
	 * An agent message from `open`: the reviewer's request it came from
	 * (that message's text), so the agent knows why it opened this.
	 */
	re?: string;
	/**
	 * An agent message's ```comment blocks the reviewer posted to GitHub
	 * (CAR-83): the block's index in the message and the text posted,
	 * which the reviewer may have edited.
	 */
	posted?: { block: number; text: string }[];
}

export type CommentRole = "reviewer" | "pr_author" | "other";

/** One of the reviewer's patch sets, as the envelope lists them. */
export interface PromptPatchset {
	number: number;
	head: string;
	mergeBase: string;
	/** ISO time. */
	startedAt: string;
}

/** The GitHub thread in the envelope (kind `github_thread_conversation`). */
interface PromptGithub {
	/** The thread's first comment on GitHub. */
	url: string;
	path: string;
	startLine: number | null;
	line: number | null;
	/** The span inside the lines, from the crb marker: both or neither. */
	startCol?: number;
	endCol?: number;
	/** The commit the thread was opened on ("" = unknown). */
	openedOn: string;
	/** The patch set `openedOn` falls in, by when the thread was opened. */
	openedOnPatchset?: number;
	outdated: boolean;
	resolved: boolean;
	comments: {
		author: { login: string; role: CommentRole };
		at: string;
		body: string;
	}[];
}

/** A span or GitHub thread conversation's envelope: the review and the code. */
export interface PromptCodeEnvelope {
	kind: "agent_thread" | "github_thread_conversation";
	review: PromptReview;
	thread: { id: string; anchor: AgentAnchor };
	/** Thread kind only; absent when GitHub couldn't be read or the thread is gone (`notice` says). */
	github?: PromptGithub;
	/**
	 * The comparison the turn answers in: a thread conversation's, or the
	 * view the reviewer's latest message on code was sent from (CAR-576).
	 */
	view?: AgentView & { targetPatchset?: number; fromPatchset?: number };
	/** Thread kind only: the PR's newest head on GitHub. */
	current?: string;
	patchsets?: PromptPatchset[];
	/** Thread kind only: the thread's placement on the viewed comparison. */
	placement?: ThreadPlacement;
	messages: PromptMessage[];
	notice?: string;
	pr?: { title: string; body: string; files: string[] };
}

/**
 * The review conversation's envelope: only its own messages, no review
 * data (owner, 2026-11-15); the agent reads the review through crb's tools.
 */
export interface PromptReviewEnvelope {
	kind: "review_conversation";
	thread: { id: string; anchor: { subject: "review" } };
	messages: PromptMessage[];
	/** Not about the review: e.g. why the agent's last tool call was refused. */
	notice?: string;
}

export type PromptEnvelope = PromptCodeEnvelope | PromptReviewEnvelope;

/**
 * GitHub's thread as the runner reads it for a turn (RunnerFacts.github):
 * the session's current read, comment roles named, its placement on the
 * viewed comparison and the code window at `openedOn` as diff text.
 */
export interface GithubThreadFacts {
	url: string;
	path: string;
	startLine: number | null;
	line: number | null;
	startCol?: number | null;
	endCol?: number | null;
	openedOn: string;
	/** When the thread was opened (published), ISO. */
	createdAt: string;
	outdated: boolean;
	resolved: boolean;
	comments: { login: string; role: CommentRole; at: string; body: string }[];
	placement?: ThreadPlacement;
	/** The code the thread was opened on, as diff text; null when unknown. */
	code?: string | null;
	/** A file comment on a box of an image (CAR-165): the box, from crb's marker. */
	region?: ImageRegion;
}

/** A relative path inside a tree: no leading `/`, no `..` segment, no NUL. */
export function isSafePath(path: string): boolean {
	return (
		path.length > 0 &&
		!path.startsWith("/") &&
		!path.includes("\0") &&
		!path.split(/[/\\]/).includes("..")
	);
}

/** A patch set as anchorFor reads it (`startedAt` ISO or ms). */
export interface AnchorPatchset {
	number: number;
	head: string;
	mergeBase: string;
	startedAt: string | number;
}

/**
 * Where a conversation was opened, to tell apart patch sets that share a
 * head (a retarget keeps the head and starts a patch set with another
 * merge base): the patch set its opening message's view showed, if it
 * says, and when it was opened.
 */
export interface AnchorOpened {
	patchset?: number;
	at?: string;
	/**
	 * The merge base the opening view numbered the anchor's old side in
	 * (its `base`), when that view was on the anchor's own head: what the
	 * page diffed when the question was asked (CAR-315). Never re-read
	 * from the base branch as it stands later, which may have absorbed
	 * the head (a stacked parent's landing, a landing by merge commit).
	 * Only for an anchor on `head` (a code window moved to another head
	 * shares the conversation's AnchorOpened, not its base).
	 */
	base?: { head: string; mergeBase: string };
}

/**
 * Where an agent thread was opened (anchorFor's AnchorOpened): the patch
 * set its first message's view showed (the since view's target too: its
 * LEFT lines are stored in that patch set's base numbers, CAR-217), and
 * the thread's opening time. A GitHub thread conversation's anchor is
 * the GitHub comment's, made before the conversation on whatever patch
 * set: only the time.
 */
export function anchorOpened(thread: {
	anchor: AgentAnchor;
	at: string;
	messages: readonly AgentMessage[];
}): AnchorOpened {
	const view = thread.messages[0]?.view;
	const target = view?.target;
	const a = thread.anchor;
	// A view on the anchor's own head recorded its merge base (CAR-276 on):
	// that base, as the page diffed it. A view stored before CAR-315 on a
	// head no patch set has recorded the review's merge base instead; that
	// window (an unmarked head after a rebase, asked before this shipped)
	// is narrow and old, and is left as stored.
	const base =
		a.subject !== "thread" &&
		a.subject !== "review" &&
		target &&
		"head" in target &&
		target.head === a.commit &&
		view?.base !== undefined &&
		OID.test(view.base) &&
		// A base that is the head itself (viewed once the base branch held
		// it) numbers no old side: never `{commit: head, side: LEFT}`.
		view.base !== a.commit
			? { base: { head: a.commit, mergeBase: view.base } }
			: {};
	return {
		at: thread.at,
		...(a.subject !== "thread" && target && "patchset" in target
			? { patchset: target.patchset }
			: {}),
		...base,
	};
}

/**
 * The patch set an anchor on head `commit` was opened on: the only one
 * with that head; of several (a retarget), the one its opening message
 * named, else the latest started by its opening (the earliest when none
 * was, the latest when the time is unknown).
 */
function patchsetOf(
	commit: string,
	patchsets: readonly AnchorPatchset[],
	opened: AnchorOpened,
): AnchorPatchset | undefined {
	const same = patchsets
		.filter((p) => p.head === commit)
		.sort((a, b) => a.number - b.number);
	if (same.length <= 1) return same[0];
	const named = same.find((p) => p.number === opened.patchset);
	if (named) return named;
	const at = opened.at ? Date.parse(opened.at) : Number.NaN;
	if (Number.isNaN(at)) return same.at(-1);
	const ms = (p: AnchorPatchset) =>
		typeof p.startedAt === "number" ? p.startedAt : Date.parse(p.startedAt);
	return same.filter((p) => ms(p) <= at).at(-1) ?? same[0];
}

/**
 * The anchor as an agent gets it (every tool: `next`'s envelope and
 * anchored file, `threads`, a thread's code window): `commit` the commit
 * its side is on. Stored, a span or thread anchor names the head it was
 * opened on, whatever its side (the code window derives the left side
 * from that head); an agent reading `{commit: head, side: LEFT, line: n}`
 * would read line n of the head, another line (CAR-222). So a LEFT
 * anchor names the merge base of the patch set it was opened on
 * (patchsetOf); on a head no patch set has (a viewed head nobody marked
 * yet), that head's own merge base from `heads` (headBases: the base the
 * page diffed it against, CAR-315), "" when it couldn't be read (never
 * the review's: its numbers are another diff's); else (the review's own
 * head, or a commit that is no OID) the review's merge base. A since-view
 * LEFT line is stored in that base's numbers (CAR-217), so the same holds
 * for it.
 * RIGHT and file anchors as they are; the review conversation's anchor
 * has no commit. The one place this rule lives: never apply it to an
 * anchor it already gave (its commit is no head then).
 */
export function anchorFor(
	anchor: AgentSpanAnchor,
	review: Pick<PromptReview, "mergeBase">,
	patchsets?: readonly AnchorPatchset[],
	opened?: AnchorOpened,
	heads?: HeadBases,
): AgentSpanAnchor;
export function anchorFor(
	anchor: AgentAnchor,
	review: Pick<PromptReview, "mergeBase">,
	patchsets?: readonly AnchorPatchset[],
	opened?: AnchorOpened,
	heads?: HeadBases,
): AgentAnchor;
export function anchorFor(
	anchor: AgentAnchor,
	review: Pick<PromptReview, "mergeBase">,
	patchsets: readonly AnchorPatchset[] = [],
	opened: AnchorOpened = {},
	heads: HeadBases = new Map(),
): AgentAnchor {
	if (anchor.subject === "review") return { subject: "review" };
	if (anchor.subject === "file" || anchor.side !== "LEFT") {
		return { ...anchor };
	}
	const ps = patchsetOpened(anchor, patchsets, opened);
	if (ps) return { ...anchor, commit: ps.mergeBase };
	const recorded = recordedBase(anchor, opened);
	if (recorded) return { ...anchor, commit: recorded };
	const own = heads.get(anchor.commit);
	if (own !== undefined) return { ...anchor, commit: own ?? "" };
	return { ...anchor, commit: review.mergeBase };
}

/**
 * The merge base the conversation's opening view recorded for `anchor`'s
 * head (AnchorOpened.base); undefined for an anchor on another head.
 */
export function recordedBase(
	anchor: { commit: string },
	opened: AnchorOpened,
): string | undefined {
	return opened.base?.head === anchor.commit
		? opened.base.mergeBase
		: undefined;
}

/**
 * The merge base of each head no patch set has (CAR-315): a viewed head
 * nobody marked yet is diffed against its own merge base with the base
 * branch, which after a rebase or a merge of the base is not the
 * review's. A string: that merge base (a checked OID); null: it couldn't
 * be read (`headBaseErrors` says why). Built by headBases, per call path.
 */
export type HeadBases = ReadonlyMap<string, string | null>;

/**
 * The heads of `anchors` whose LEFT side anchorFor needs a merge base
 * for: a LEFT line or thread anchor on an OID that is no patch set's
 * head (patchsetOpened) and not the review's own head (whose merge base
 * is the review's); each read once through `base` (git, a checked OID).
 * A failed read is null, its error in `errors`.
 */
export async function headBases(
	anchors: readonly { anchor: AgentAnchor; opened?: AnchorOpened }[],
	review: Pick<PromptReview, "mergeBase" | "head">,
	patchsets: readonly AnchorPatchset[],
	base: (head: string) => Promise<string>,
): Promise<{ heads: HeadBases; errors: ReadonlyMap<string, string> }> {
	const wanted = new Set<string>();
	for (const { anchor, opened } of anchors) {
		if (anchor.subject === "review" || anchor.subject === "file") continue;
		if (anchor.side !== "LEFT") continue;
		if (!OID.test(anchor.commit)) continue;
		if (anchor.commit === review.head.commit) continue;
		if (patchsetOpened(anchor, patchsets, opened)) continue;
		// Its opening view recorded the base it was asked in: no read.
		if (opened && recordedBase(anchor, opened)) continue;
		wanted.add(anchor.commit);
	}
	const heads = new Map<string, string | null>();
	const errors = new Map<string, string>();
	await Promise.all(
		[...wanted].map(async (head) => {
			try {
				const mb = (await base(head)).trim();
				if (!OID.test(mb)) throw new Error("its merge base isn't a commit id");
				// The base branch holds the head itself (a landing by merge
				// commit): its "merge base" is the head, and a LEFT line there
				// would name the head's own line (CAR-222). No base then.
				if (mb === head) {
					throw new Error("the base branch now contains this head");
				}
				heads.set(head, mb);
			} catch (error) {
				heads.set(head, null);
				errors.set(
					head,
					(error instanceof Error ? error.message : String(error))
						.split("\n")[0]
						?.trim() ?? "",
				);
			}
		}),
	);
	return { heads, errors };
}

/**
 * The notice for anchors whose head's merge base couldn't be read
 * (headBases' errors): their removed line's commit is "", never another
 * comparison's merge base. Undefined when every one was read.
 */
export function headBaseNotice(
	errors: ReadonlyMap<string, string>,
): string | undefined {
	if (errors.size === 0) return undefined;
	return [...errors]
		.map(
			([head, why]) =>
				`The merge base of ${head} can't be read now${why ? ` (${why})` : ""}: the removed (LEFT) lines anchored on it name no commit; don't take the review's merge base for it.`,
		)
		.join("\n");
}

/** A full commit id (SHA-1 or SHA-256), lowercase. */
export const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The patch set a conversation was opened on (patchsetOf, by the head its
 * anchor names); undefined when that head is no patch set's (a viewed head
 * nobody marked on). Its merge base and head are the diff its first
 * question showed (CAR-53: a follow-up's hunk comes from there, whatever
 * was pushed since).
 */
export function patchsetOpened(
	anchor: { commit: string },
	patchsets: readonly AnchorPatchset[] = [],
	opened: AnchorOpened = {},
): AnchorPatchset | undefined {
	return patchsetOf(anchor.commit, patchsets, opened);
}

/**
 * A thread conversation's envelope (kind `github_thread_conversation`),
 * not yet sanitised: `github` only when GitHub's thread was read (never a
 * made-up `resolved`), the view with its patch set numbers, `current`, the
 * patch sets and the placement.
 */
export function threadEnvelope(input: {
	review: PromptReview;
	thread: { id: string; anchor: AgentAnchor; opened?: AnchorOpened };
	/** headBases' merge bases of heads no patch set has (CAR-315). */
	heads?: HeadBases;
	github: GithubThreadFacts | null;
	view: AgentView;
	current: string;
	patchsets: readonly PromptPatchset[];
	messages: PromptMessage[];
	notice?: string;
	pr?: PromptCodeEnvelope["pr"];
}): PromptCodeEnvelope {
	const { review, thread, github: g, view, patchsets } = input;
	const numberOf = (head: string) =>
		patchsets.find((p) => p.head === head)?.number;
	const targetPatchset =
		"patchset" in view.target ? view.target.patchset : numberOf(view.right);
	const fromPatchset =
		"patchset" in view.from ? view.from.patchset : numberOf(view.left);
	let github: PromptGithub | undefined;
	if (g) {
		const opened = openedOn(
			g.createdAt,
			patchsets.map((p) => ({
				number: p.number,
				startedAt: Date.parse(p.startedAt),
			})),
		);
		const cols =
			typeof g.startCol === "number" && typeof g.endCol === "number"
				? { startCol: g.startCol, endCol: g.endCol }
				: {};
		github = {
			url: g.url,
			path: g.path,
			startLine: g.startLine,
			line: g.line,
			...cols,
			openedOn: g.openedOn,
			...(opened !== null && g.openedOn !== ""
				? { openedOnPatchset: opened }
				: {}),
			outdated: g.outdated,
			resolved: g.resolved,
			comments: g.comments.map((c) => ({
				author: { login: c.login, role: c.role },
				at: c.at,
				body: c.body,
			})),
		};
	}
	return {
		kind: "github_thread_conversation",
		review,
		thread: {
			id: thread.id,
			anchor: anchorFor(
				thread.anchor,
				review,
				patchsets,
				thread.opened,
				input.heads,
			),
		},
		...(github ? { github } : {}),
		view: {
			...view,
			...(targetPatchset !== undefined ? { targetPatchset } : {}),
			...(fromPatchset !== undefined ? { fromPatchset } : {}),
		},
		current: input.current,
		patchsets: patchsets.map((p) => ({ ...p })),
		...(g?.placement ? { placement: g.placement } : {}),
		messages: input.messages,
		...(input.notice ? { notice: input.notice } : {}),
		...(input.pr ? { pr: input.pr } : {}),
	};
}

/**
 * The answer's text without a final `[suggest-resolve]` line, and whether
 * it had one: the last non-blank line holding exactly the marker (spaces
 * around it aside). A marker anywhere else is plain text.
 */
export function takeSuggestion(text: string): {
	text: string;
	suggests: boolean;
} {
	const lines = text.split("\n");
	let last = lines.length - 1;
	while (last >= 0 && (lines[last] ?? "").trim() === "") last--;
	if (last < 0 || (lines[last] ?? "").trim() !== SUGGEST_RESOLVE) {
		return { text, suggests: false };
	}
	return { text: lines.slice(0, last).join("\n").trimEnd(), suggests: true };
}

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const PICTURE = /<picture\b[\s\S]*?(?:<\/picture\s*>|$)/gi;
const IMG = /<img\b[^>]*>?/gi;
const ZERO_WIDTH = /[\u200B\u200C\u200E\u200F\u2060-\u2064\uFEFF]/g;
/** A zero-width joiner not inside an emoji sequence (an emoji ZWJ sequence keeps its own). */
const LONE_ZWJ =
	/\u{200D}(?!\p{Extended_Pictographic})|(?<!\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u{FE0F})\u{200D}/gu;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are what it strips
const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: C0 controls are what it strips
const C0 = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
/** Unicode tag characters (invisible ASCII look-alikes). */
const TAGS = /[\u{E0000}-\u{E007F}]/gu;

/**
 * Third-party text (a PR's title and body) as it may enter an envelope:
 * without HTML comments, <picture>, <img>, zero-width (a joiner inside an
 * emoji sequence stays) and bidi characters,
 * ANSI CSI sequences, C0 controls (tab, newline and return stay) and
 * Unicode tag characters (U+E0000–U+E007F).
 */
export function sanitizeThirdParty(text: string): string {
	return sanitizeText(
		text.replace(HTML_COMMENT, "").replace(PICTURE, "").replace(IMG, ""),
	);
}

/**
 * sanitizeThirdParty without its HTML rules, for text only ever shown as
 * text (an agent's stderr, CAR-143): zero-width (a joiner inside an emoji
 * sequence stays) and bidi characters, ANSI CSI sequences, C0 controls
 * (tab, newline and return stay) and Unicode tag characters.
 */
export function sanitizeText(text: string): string {
	return text
		.replace(ZERO_WIDTH, "")
		.replace(LONE_ZWJ, "")
		.replace(BIDI, "")
		.replace(ANSI_CSI, "")
		.replace(C0, "")
		.replace(TAGS, "");
}

/**
 * A one-line label from a third party (a joined session's name, machine,
 * harness): sanitised, every run of whitespace, line separators and NEL
 * one space, C1 controls gone, trimmed, at most `max` code points (a
 * surrogate pair is never split).
 */
export function oneLine(text: string, max: number): string {
	const flat = sanitizeThirdParty(text)
		.replace(/[\s\u0085]+/g, " ")
		.replace(/[\u0080-\u009f]/g, "")
		.trim();
	return Array.from(flat).slice(0, max).join("").trim();
}

/**
 * `env` with every text from the PR sanitised (sanitizeThirdParty): the
 * base and head ref names, the anchor's path, the PR's
 * title, body and file paths, the GitHub thread's url, path, comment
 * logins and bodies, the placement's paths, and the notice (it may name a
 * path or an error from GitHub). The reviewer's and the agent's messages stay.
 */
export function sanitizeEnvelope<E extends PromptEnvelope>(env: E): E;
export function sanitizeEnvelope(env: PromptEnvelope): PromptEnvelope {
	const s = sanitizeThirdParty;
	if (env.kind === "review_conversation") {
		// Its own messages as written, like every envelope's; nothing else.
		return {
			kind: env.kind,
			thread: { id: env.thread.id, anchor: { subject: "review" } },
			messages: env.messages,
			...(env.notice !== undefined ? { notice: s(env.notice) } : {}),
		};
	}
	const { review, thread, pr, github, placement, notice } = env;
	return {
		...env,
		review: {
			...review,
			base: { ...review.base, ref: s(review.base.ref) },
			head: { ...review.head, ref: s(review.head.ref) },
		},
		thread: {
			...thread,
			anchor:
				thread.anchor.subject === "review"
					? { subject: "review" }
					: { ...thread.anchor, path: s(thread.anchor.path) },
		},
		...(pr
			? {
					pr: {
						title: s(pr.title),
						body: s(pr.body),
						files: pr.files.map(s),
					},
				}
			: {}),
		...(github
			? {
					github: {
						...github,
						url: s(github.url),
						path: s(github.path),
						comments: github.comments.map((c) => ({
							...c,
							author: { ...c.author, login: s(c.author.login) },
							body: s(c.body),
						})),
					},
				}
			: {}),
		...(placement ? { placement: sanitizePlacement(placement) } : {}),
		...(notice !== undefined ? { notice: s(notice) } : {}),
	};
}

/** A placement's paths sanitised; its code text is code, like the hunk. */
function sanitizePlacement(p: ThreadPlacement): ThreadPlacement {
	const s = sanitizeThirdParty;
	switch (p.kind) {
		case "placed":
		case "changed":
			return { ...p, anchor: { ...p.anchor, path: s(p.anchor.path) } };
		case "unplaced":
			return {
				...p,
				path: s(p.path),
				...(p.movedTo !== undefined ? { movedTo: s(p.movedTo) } : {}),
			};
		case "file":
		case "outside":
		case "pending":
			return { ...p, path: s(p.path) };
	}
}
