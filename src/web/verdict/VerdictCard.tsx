import {
	AlertIcon,
	CheckCircleIcon,
	ClockIcon,
	InfoIcon,
	SkipIcon,
} from "@primer/octicons-react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
	type ComponentType,
	type KeyboardEvent,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { RepoHome } from "../../shared/home";
import { countedProgress, shownCoverage } from "../../shared/progress";
import type {
	PrOverview,
	ReviewThread,
	ReviewVerdict,
	SessionInfo,
	VerdictEvent,
	VerdictFacts,
	VerdictSince,
} from "../../shared/types";
import { sinceHeadKey, verdictHeadKey, verdictQuery } from "../api";
import {
	useArtifactsCounted,
	withArtifacts,
} from "../artifacts/useArtifactFiles";
import {
	attentionKey,
	prPeople,
	settledAttention,
	useAttention,
} from "../attention/attentionApi";
import { NextLine, useNextLine } from "../attention/NextLine";
import { FiligreeLabel } from "../brand/Filigree";
import {
	SmileSkullIcon,
	SternSkullIcon,
	TalkSkullIcon,
} from "../brand/SkullIcon";
import {
	CommentPreview,
	PreviewToggle,
	useWritePreview,
} from "../CommentPreview";
import { Meter, WhitespaceLeftOut } from "../files/ProgressBar";
import { useReviewView } from "../files/useSetStates";
import { petalBurst } from "../flair/petalBurst";
import { repoKey } from "../home/homeApi";
import { LabeledIcon } from "../overview/parts";
import { WriteWarnings } from "../overview/WriteWarnings";
import { RelativeTime } from "../RelativeTime";
import { useReviewId } from "../reviewId";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { useThreadWriter, useThreadWrites } from "../threads/threadWrites";
import { safeHref } from "../ui";
import { ignoreWhitespace } from "../viewSettings";
import { isViewer } from "./blockers";
import { useKeptSlot } from "./keptSlot";
import { verdictCommitOf } from "./verdictCommit";
import { useVerdictDraft, verdictDraftFor } from "./verdictDraft";

/** The owner's words for each verdict (verbatim): each button's tooltip. */
export const VERDICT_TIPS: Record<VerdictEvent, string> = {
	APPROVE: "Allow merging after remaining comments are resolved",
	COMMENT: "No approval, but approval by someone else acceptable",
	REQUEST_CHANGES: "Disallow merging without another review",
};

export const OWN_PR_TIP = "Authors can't approve their own PR";

/** The viewer's standing opinion, as Comment's tooltip and its notice name it. */
const OPINION_NAME = {
	APPROVED: "approval",
	CHANGES_REQUESTED: "request for changes",
} as const;

/**
 * The viewer's approval or change request standing on GitHub (Comment
 * withdraws it): the verdict read's, else the Overview's opinion.
 */
function standingOpinion(
	facts: VerdictFacts | undefined,
	overview: PrOverview,
): keyof typeof OPINION_NAME | null {
	const state = facts
		? facts.reviews.find((r) => r.you)?.state
		: overview.reviews.find((r) => r.you)?.opinion;
	return state === "APPROVED" || state === "CHANGES_REQUESTED" ? state : null;
}

/** A verdict's icon: a calavera for each verdict, an octicon for dismissed. */
// Decorative either way: SkullIcon always is, and so is an unlabelled octicon.
type VerdictIcon = ComponentType<{ size?: number }>;

const BUTTONS: {
	event: VerdictEvent;
	label: string;
	short: string;
	icon: VerdictIcon;
	className: string;
}[] = [
	{
		event: "APPROVE",
		label: "Approve",
		short: "Approve",
		icon: SmileSkullIcon,
		className: "border-ok/60 bg-ok/10 text-ok hover:bg-ok/20",
	},
	{
		event: "COMMENT",
		label: "Comment",
		short: "Comment",
		icon: TalkSkullIcon,
		className: "border-line-strong bg-raised text-ink-soft hover:bg-overlay",
	},
	{
		event: "REQUEST_CHANGES",
		label: "Request changes",
		short: "Changes",
		icon: SternSkullIcon,
		className: "border-bad/60 bg-bad/10 text-bad hover:bg-bad/20",
	},
];

/** "You approved", as a verdict's state reads after the reviewer's name. */
const YOUR: Record<
	ReviewVerdict,
	{ text: string; icon: VerdictIcon; tone: string }
> = {
	APPROVED: { text: "You approved", icon: SmileSkullIcon, tone: "text-ok" },
	CHANGES_REQUESTED: {
		text: "You requested changes",
		icon: SternSkullIcon,
		tone: "text-bad",
	},
	COMMENTED: {
		text: "You commented",
		icon: TalkSkullIcon,
		tone: "text-muted",
	},
	DISMISSED: {
		text: "Your review was dismissed",
		icon: SkipIcon,
		tone: "text-muted",
	},
};

const STATE_OF: Record<VerdictEvent, ReviewVerdict> = {
	APPROVE: "APPROVED",
	COMMENT: "COMMENTED",
	REQUEST_CHANGES: "CHANGES_REQUESTED",
};

/** Why every button is off here, if they are: as-of, another viewer, merged, closed. */
function offReason(overview: PrOverview): string | null {
	if (overview.writes === "as-of") return "Shown as of a past moment";
	if (overview.writes === "viewer") return "Viewing as someone else";
	if (overview.writes === "old-review") return "An earlier review";
	if (overview.state === "MERGED") return "Merged: a verdict no longer counts";
	if (overview.state === "CLOSED") return "Closed: a verdict no longer counts";
	return null;
}

/** The reviewer's verdict on GitHub now: one on its way first, then the read's. */
function CurrentVerdict(props: {
	facts: VerdictFacts | undefined;
	overview: PrOverview;
}) {
	const { verdict } = useThreadWrites();
	if (verdict) {
		const shown = YOUR[STATE_OF[verdict.event]];
		return (
			<p
				data-testid="your-verdict"
				className={`flex flex-wrap items-center gap-x-1.5 text-sm ${shown.tone}`}
			>
				<shown.icon size={16} />
				{shown.text} just now
				<LabeledIcon icon={ClockIcon} label="Sending" className="text-warn" />
			</p>
		);
	}
	const since = props.facts?.since;
	if (since) {
		const shown = YOUR[since.state];
		const sha = since.head.slice(0, 7);
		const href = safeHref(since.url);
		return (
			<p
				data-testid="your-verdict"
				className={`flex flex-wrap items-center gap-x-1.5 text-sm ${shown.tone}`}
			>
				<shown.icon size={16} />
				<span className="min-w-0">
					{shown.text}{" "}
					{href ? (
						<a
							href={href}
							target="_blank"
							rel="noreferrer"
							data-testid="verdict-since-commit"
							// A 40px tap target on a phone, inline text from sm up.
							className="inline-flex min-h-10 items-center font-mono text-xs text-link hover:underline focus-visible:outline-2 focus-visible:outline-accent sm:min-h-0"
						>
							{sha}
						</a>
					) : (
						<span
							data-testid="verdict-since-commit"
							className="font-mono text-xs"
						>
							{sha}
						</span>
					)}{" "}
					<span className="text-muted">(PS{since.patchset}),</span>{" "}
					<RelativeTime iso={since.at} className="text-muted" />
				</span>
			</p>
		);
	}
	const fromFacts = props.facts?.reviews.find((r) => r.you);
	const mine = fromFacts ?? props.overview.reviews.find((r) => r.you);
	if (!mine) return null;
	const shown = YOUR[mine.state];
	const earlier =
		fromFacts && props.facts && fromFacts.commitId !== props.facts.head;
	return (
		<p
			data-testid="your-verdict"
			className={`flex flex-wrap items-center gap-x-1.5 text-sm ${shown.tone}`}
		>
			<shown.icon size={16} />
			{shown.text}
			<RelativeTime iso={mine.submittedAt} className="text-muted" />
			{earlier && <span className="text-muted">· on an earlier push</span>}
		</p>
	);
}

const plural = (n: number, word: string) =>
	`${n} ${n === 1 ? word : `${word}s`}`;

/** What happened to reach the head, for "Rebased, same diff". */
const SAME_DIFF: Record<string, string> = {
	S1: "New commits",
	S3: "Base merged in",
	S4a: "Rebased",
	S4b: "Rebased",
	S4c: "Rebased",
	S5: "Squashed",
	S6: "Head moved back",
	S7: "Retargeted",
};

type SinceDone = Extract<VerdictSince["changes"], { status: "done" }>;

/**
 * Nothing to re-read since the verdict: only an identical diff with no
 * reworked, new or gone cluster in the engine's answer (principle 2: an
 * unreviewed cluster the engine calls new still needs eyes).
 */
export function nothingToReread(changes: VerdictSince["changes"]): boolean {
	return (
		changes.status === "done" &&
		changes.identical &&
		changes.reworked === 0 &&
		changes.new === 0 &&
		changes.gone === 0
	);
}

/**
 * The since line's counts as the reviewer reads them: with "Ignore
 * whitespace" on, every one without the whitespace-only clusters (the
 * server's withoutWhitespaceOnly, absent when the same), so the line's
 * numbers all come from the same choice.
 */
export function sinceCounts(c: SinceDone, ignoreWs: boolean): SinceDone {
	const { withoutWhitespaceOnly: without, ...counts } = c;
	return ignoreWs && without ? { ...counts, ...without } : counts;
}

/**
 * What changed since the verdict as the card shows it, the line and the
 * Approve button alike: done counts picked by the switch (sinceCounts),
 * pending and failed as they are.
 */
function shownChanges(
	changes: VerdictSince["changes"],
	ignoreWs: boolean,
): VerdictSince["changes"] {
	return changes.status === "done" ? sinceCounts(changes, ignoreWs) : changes;
}

/**
 * "3 commits · 2 files" (and "· reviewed code gone"). No cluster counts
 * (CAR-532): the files are those with anything reworked or new.
 */
export function sinceLine(c: SinceDone): string {
	const parts = [plural(c.commits, "commit")];
	if (c.files > 0) parts.push(plural(c.files, "file"));
	if (c.gone > 0) parts.push("reviewed code gone");
	return parts.join(" · ");
}

const COMPARING = "Comparing with your verdict";

/** The since line while what changed is still on its way. */
function SincePending() {
	return (
		<p
			data-testid="verdict-since"
			data-state="pending"
			aria-busy="true"
			className="flex min-h-6 items-center gap-1.5 text-sm text-muted"
		>
			<b className="font-semibold text-ink-soft">Since then:</b>
			<Spinner label={COMPARING} size={14} />
		</p>
	);
}

type Counted = ReturnType<typeof countedProgress>;

/**
 * The review's progress as the verdict shows it: with "Ignore whitespace"
 * on, without whitespace-only clusters (countedProgress), as the Files
 * page's bar counts; and how many that left out. Null without a review.
 */
function useCountedReview(
	review: ReturnType<typeof useReviewView>["data"],
): Counted | null {
	const ignoreWs = ignoreWhitespace.use();
	return useMemo(
		() =>
			!review
				? null
				: ignoreWs
					? countedProgress(review.files)
					: { progress: review.progress, leftOut: 0 },
		[review, ignoreWs],
	);
}

/**
 * Under the reviewer's verdict, what changed since it (VerdictFacts.since):
 * a spinner while the engine computes, the counts with the target patch
 * set's meter, or "Rebased, same diff · nothing to re-read".
 */
function SinceVerdict(props: {
	since: VerdictSince;
	review: ReturnType<typeof useReviewView>["data"];
	/** The review's progress as counted ("Ignore whitespace": countedReview). */
	counted: Counted | null;
}) {
	const { since, review } = props;
	const changes = shownChanges(since.changes, ignoreWhitespace.use());
	if (changes.status === "pending") return <SincePending />;
	if (changes.status === "failed") {
		return (
			<p
				data-testid="verdict-since"
				data-state="failed"
				className="flex min-h-6 items-start gap-1.5 text-sm text-bad"
			>
				<AlertIcon size={16} aria-hidden className="mt-0.5 shrink-0" />
				<span className="min-w-0 break-words">
					<b className="font-semibold">Since then:</b> couldn't be compared ·{" "}
					{changes.message}
				</span>
			</p>
		);
	}
	if (nothingToReread(changes)) {
		return (
			<p
				data-testid="verdict-since"
				data-state="same"
				className="flex min-h-6 flex-wrap items-center gap-1.5 text-sm text-ok"
			>
				<CheckCircleIcon size={16} aria-hidden />
				<span>
					<b className="font-semibold">
						{SAME_DIFF[changes.shape] ?? "Rebased"}, same diff
					</b>{" "}
					· nothing to re-read
				</span>
			</p>
		);
	}
	const target = since.to.patchset;
	const onTarget = target !== null && review?.patchset === target;
	// In lines, files while only lineless changes are left (shownCoverage).
	const shown =
		onTarget && props.counted ? shownCoverage(props.counted.progress) : null;
	const counts = shown
		? { total: shown.total, reviewed: shown.done, crossedOff: 0 }
		: null;
	const leftOut = onTarget ? (props.counted?.leftOut ?? 0) : 0;
	const left = shown?.total ?? 0;
	const word = shown ? (left === 1 ? shown.unit.slice(0, -1) : shown.unit) : "";
	return (
		<div
			data-testid="verdict-since"
			data-state="changed"
			className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-warn"
		>
			<span className="min-w-0">
				<b className="font-semibold">Since then:</b>{" "}
				<span className="text-ink-soft">{sinceLine(changes)}</span>
			</span>
			{counts && (
				<Tooltip
					content={`${counts.reviewed} of ${left} ${word} reviewed on PS${target}`}
				>
					{(trigger) => (
						<span
							{...trigger}
							data-testid="verdict-since-meter"
							className="flex items-center gap-1.5"
						>
							<Meter
								counts={counts}
								incomplete={counts.reviewed < left}
								className="h-1.5 w-24 sm:w-40"
							/>
							<span className="font-mono text-xs text-muted">
								{counts.reviewed} / {left} {word} on PS{target}
							</span>
						</span>
					)}
				</Tooltip>
			)}
			{counts && leftOut > 0 && <WhitespaceLeftOut count={leftOut} />}
		</div>
	);
}

/**
 * Asks for the verdict facts again when the head a verdict goes on moved
 * since they were asked for (the head check found a new one, a patch set
 * started): the server works out `since` when served, from its kept read
 * of GitHub. Against the key the answer was asked under, not the one the
 * card mounted with: a head check landing before the card shows would
 * otherwise leave an answer from before it (no since line) for good (CAR-180).
 * True while the answer on screen is such an old one (asked again).
 */
function useSinceFollowsHead(
	session: SessionInfo,
	facts: VerdictFacts | undefined,
): boolean {
	const client = useQueryClient();
	const key = sinceHeadKey(session);
	const under = facts ? verdictHeadKey(client) : undefined;
	// Your verdict on the head itself, nothing since it on screen: so the
	// server says too, whatever the patch set's number (a first verdict
	// starts PS1, CAR-309). Asked again all the same, never pending: no
	// "Comparing" between "Sending" and live, no row pushing the buttons.
	const onHead =
		facts?.since === null &&
		session.head !== null &&
		facts.yourVerdict?.commitId === session.head.oid;
	const stale = under !== undefined && under !== key && !onHead;
	// Again for each answer that lands under an old key (the head moved
	// while it was asked).
	useEffect(() => {
		if (under !== undefined && under !== key)
			void client.invalidateQueries({ queryKey: verdictQuery.queryKey });
	}, [client, under, key]);
	return stale;
}

/**
 * The reviewer's verdict: what they said last, Approve / Comment / Request
 * changes (each with the owner's tooltip), and "Include a message". Always
 * allowed whatever the review's progress (owner: "approving/requesting
 * changes can be done regardless of the state of the review"); progress
 * shows as information only. Comment and Request changes need a message
 * (GitHub refuses them without one): pressed with none, the box opens and
 * takes focus instead. One verdict at a time: the buttons wait while one
 * is on its way. On the Final Verdict tab under the blockers, and after
 * the last file in Files changed with a link to them (`blockers`).
 */
export function VerdictCard(props: {
	place: "tab" | "files";
	facts: VerdictFacts | undefined;
	overview: PrOverview;
	session: SessionInfo;
	threads: readonly ReviewThread[] | undefined;
	/** The Files end card: how many blockers (null while unknown). */
	blockers?: number | null;
	/**
	 * Clicks (the verdicts, "Include a message") before this
	 * `performance.now()` time are ignored: the card just rose under the
	 * pointer as the last file finished, so a double click's second click
	 * was meant for that file (FilesPage's move-on).
	 */
	ignoreClicksUntil?: number;
}) {
	const { overview, session, place } = props;
	const reviewId = useReviewId();
	const ignoreWs = ignoreWhitespace.use();
	const client = useQueryClient();
	const writer = useThreadWriter();
	const writes = useThreadWrites();
	const draft = useVerdictDraft();
	const store = verdictDraftFor(client);
	const [checked, setChecked] = useState(() => store.text() !== "");
	// A refused verdict's message is back: the box opens on it.
	const hasText = draft.text !== "";
	useEffect(() => {
		if (hasText) setChecked(true);
	}, [hasText]);
	const editor = useRef<HTMLTextAreaElement>(null);
	const [focusAsk, setFocusAsk] = useState(0);
	useEffect(() => {
		if (focusAsk > 0) editor.current?.focus();
	}, [focusAsk]);
	const view = useWritePreview({
		initial: "write",
		text: checked ? draft.text : "",
		box: editor,
	});
	const previewing = view.mode === "preview";
	useLayoutEffect(() => {
		const el = editor.current;
		if (!el || previewing) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + 2}px`;
	});
	const headingId = useId();
	const boxId = useId();
	const off = offReason(overview);
	// A verdict out (a resent or discarded one too) shows as sending: the
	// buttons wait for it, and say so.
	const sending = writes.verdict !== null;
	// The answer on screen predates the head (asked again): what changed
	// since the reviewer's verdict, and so the commit a verdict goes on,
	// is on its way. Pending, never "nothing since" (principle 8).
	const stale =
		useSinceFollowsHead(session, props.facts) &&
		Boolean(props.facts?.yourVerdict);
	const reasonOf = (event: VerdictEvent) =>
		off ??
		(sending ? "Sending your verdict" : null) ??
		(stale ? COMPARING : null) ??
		(overview.youAuthor && event !== "COMMENT" ? OWN_PR_TIP : null);
	const standing = standingOpinion(props.facts, overview);
	const tipOf = (event: VerdictEvent) =>
		event === "COMMENT" && standing ? (
			// Text nodes, not an element: a hidden tip's description keeps them.
			<>
				{VERDICT_TIPS.COMMENT}
				<br />
				{`Replaces your ${OPINION_NAME[standing]}`}
			</>
		) : (
			VERDICT_TIPS[event]
		);
	const stillStands = writes.verdictStillStands;
	const handoffFailed = writes.verdictHandoffFailed;
	// The Next line (CAR-47): who holds the turn after this verdict.
	const pr = session.pr;
	const handing = !off && overview.writes === "on" && overview.state === "OPEN";
	const attention = useAttention(pr.owner, pr.repo, pr.number, handing);
	// The line builds from a current set only: an old answer (CAR-463) is
	// still loading; one whose refresh failed, an error.
	const current = settledAttention(attention.data);
	const line = useNextLine(current, session.viewer, "review");
	// Avatars from Home's rows, the set's own and the viewer's; else initials.
	const people = prPeople(
		client
			.getQueryData<RepoHome>(repoKey(`${pr.owner}/${pr.repo}`))
			?.rows.find((r) => r.number === pr.number)?.people,
		attention.data,
		{ login: session.viewer, avatarUrl: session.viewerAvatarUrl ?? "" },
	);
	const nextOf = () => {
		const a = current;
		if (!handing || !a) return undefined;
		// The author's line emptied: the set stays theirs.
		const next = line.value.length > 0 ? line.value : [a.author];
		return { next, removed: line.removed };
	};
	// A verdict landed (or settled): the set moved; the line starts afresh.
	const wasSending = useRef(false);
	useEffect(() => {
		if (wasSending.current && !sending) {
			line.reset();
			void client.invalidateQueries({
				queryKey: attentionKey(pr.owner, pr.repo, pr.number),
			});
			// Its Home row too: asked again when Home is next opened.
			void client.invalidateQueries({
				queryKey: repoKey(`${pr.owner}/${pr.repo}`),
			});
		}
		wasSending.current = sending;
	});
	const since = props.facts?.since ?? null;
	// With a verdict to compare, every verdict goes on the head it is
	// compared with (the latest patch set's, or the PR's head past it,
	// which the verdict then starts); else on the snapshot's, as before.
	const commit = verdictCommitOf(props.facts, session);
	// "Approve again" exactly when the since line says nothing to re-read:
	// the same counts, picked by the same switch (CAR-266).
	const again =
		since !== null &&
		since.state === "APPROVED" &&
		nothingToReread(shownChanges(since.changes, ignoreWs));
	// The verdict goes on an older commit than the PR's head (no since
	// line: the snapshot's); or, with one, the PR's head moved back onto an
	// earlier patch set's (S6): that is still the head, said as such.
	const latest = Math.max(0, ...session.patchsets.map((p) => p.number));
	const movedBack =
		!off &&
		since !== null &&
		since.to.patchset !== null &&
		since.to.patchset < latest
			? since.to.patchset
			: null;
	const older =
		!off &&
		!stale &&
		!since &&
		session.snapshotHead !== "" &&
		session.snapshotHead !== session.currentHead;
	// Gone on its own (a mark starts a patch set): its room stays a while,
	// unless a "Comparing" row or the since line took its place.
	const olderSlot = useKeptSlot<HTMLParagraphElement>(
		older,
		!off && !stale && !since,
	);
	const early = () => performance.now() < (props.ignoreClicksUntil ?? 0);
	const press = (event: VerdictEvent, button: Element) => {
		if (early() || reasonOf(event)) return;
		const text = store.text();
		// The burst plays on the press that sends it (CAR-404), not on GitHub's answer.
		const sent = () => petalBurst(button, `verdict-${event}`);
		if (event === "APPROVE") {
			const body = checked && text.trim() ? text : undefined;
			if (writer.submitVerdict(event, body, commit, nextOf())) {
				sent();
				if (body) setChecked(false);
			}
			return;
		}
		if (!checked || !text.trim()) {
			// GitHub needs a message for these: the box, ready to type in.
			setChecked(true);
			setFocusAsk((n) => n + 1);
			return;
		}
		if (writer.submitVerdict(event, text, commit, nextOf())) {
			sent();
			setChecked(false);
		}
	};
	const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
		view.onKeyDown(e);
		if (e.key === "Escape") {
			e.preventDefault();
			e.currentTarget.blur();
		}
	};

	// Information only: never a condition. With the review's artifacts
	// (CAR-438), as Files changed's one bar counts; none until they are in.
	const { data: review } = useReviewView();
	const counted = useCountedReview(review);
	const artifacts = useArtifactsCounted(ignoreWhitespace.use());
	const withArts =
		counted && !artifacts.pending && !artifacts.error
			? withArtifacts(counted, artifacts.counted)
			: null;
	const lines = withArts?.progress.lines;
	const mine = (props.threads ?? []).filter(
		(t) => isViewer(t.author, session.viewer) && t.unavailable === undefined,
	);
	const open = mine.filter((t) => !t.resolved).length;
	const reviewedText =
		lines && lines.total > 0
			? `You reviewed ${lines.reviewed} of ${lines.total - lines.crossedOff} lines`
			: null;
	// The `~` follows the lines it is about, and shows whenever anything was
	// left out, even when that is everything (no lines to count).
	const leftOut = withArts?.leftOut ?? 0;
	const threadsText =
		mine.length > 0
			? `${open} of your threads ${open === 1 ? "is" : "are"} open`
			: null;
	return (
		<section
			aria-labelledby={headingId}
			data-testid={`verdict-card-${place}`}
			// When it takes clicks again (`performance.now()`), for tests to wait on.
			data-clicks-from={
				props.ignoreClicksUntil === undefined
					? undefined
					: Math.ceil(props.ignoreClicksUntil)
			}
			className={`space-y-3 rounded-xl border border-line-strong bg-surface p-4 ${place === "files" ? "mx-auto mt-6 max-w-3xl" : ""}`}
		>
			{/* Overview's section header, over the card's padding: the title,
			    then the reviewer's standing verdict under it as a subtitle. */}
			<div className="-mx-4 -mt-4 rounded-t-xl border-b border-line bg-raised px-4 py-3">
				<h2
					id={headingId}
					className="text-[0.8125rem] font-semibold tracking-[0.2em] text-label uppercase"
				>
					<FiligreeLabel
						label={place === "tab" ? "Your verdict" : "Final verdict"}
					/>
				</h2>
				<div
					data-testid="verdict-subtitle"
					className="mt-1 flex flex-wrap items-center justify-center gap-x-3 empty:hidden"
				>
					<CurrentVerdict facts={props.facts} overview={overview} />
					{place === "files" && (
						<Link
							to="/r/$id/verdict"
							params={{ id: reviewId }}
							data-testid="verdict-blockers-link"
							className="flex min-h-10 items-center rounded-md px-1 text-sm font-medium text-link hover:underline focus-visible:outline-2 focus-visible:outline-accent"
						>
							{props.blockers === null || props.blockers === undefined
								? "Blockers"
								: `Blockers: ${props.blockers}`}
						</Link>
					)}
				</div>
			</div>
			{stale && !writes.verdict ? (
				<SincePending />
			) : (
				since &&
				!writes.verdict && (
					<SinceVerdict since={since} review={review} counted={counted} />
				)
			)}
			{(reviewedText || leftOut > 0 || threadsText) && (
				<p
					data-testid="verdict-info"
					className="flex flex-wrap items-center text-xs text-muted"
				>
					{reviewedText}
					{leftOut > 0 && <WhitespaceLeftOut count={leftOut} />}
					{threadsText && (
						<span>
							{(reviewedText || leftOut > 0) && (
								<span className="whitespace-pre"> · </span>
							)}
							{threadsText}
						</span>
					)}
				</p>
			)}
			{overview.writes === "on" && overview.state === "OPEN" && (
				<WriteWarnings pr={overview} threads={undefined} />
			)}
			{stillStands && (
				<p
					data-testid="verdict-still-stands"
					role="status"
					className="flex items-start gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn"
				>
					<AlertIcon size={16} aria-hidden className="mt-0.5 shrink-0" />
					<span className="min-w-0 break-words">
						Commented; your {OPINION_NAME[stillStands.state]} still stands:{" "}
						{stillStands.message}
					</span>
				</p>
			)}
			{handoffFailed && (
				<p
					data-testid="verdict-handoff-failed"
					role="status"
					className="flex items-start gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn"
				>
					<AlertIcon size={16} aria-hidden className="mt-0.5 shrink-0" />
					<span className="min-w-0 break-words">
						Posted; not handed on: {handoffFailed}
					</span>
				</p>
			)}
			{older && (
				<p
					ref={olderSlot.ref}
					data-testid="verdict-older"
					className="flex items-center gap-1.5 text-sm text-warn"
				>
					<InfoIcon size={16} aria-hidden />
					On {commit.slice(0, 7)}, an older commit
				</p>
			)}
			{!older && olderSlot.kept !== null && (
				<div
					aria-hidden
					data-testid="verdict-older-kept"
					style={{ height: olderSlot.kept }}
				/>
			)}
			{movedBack !== null && (
				<p
					data-testid="verdict-moved-back"
					className="flex items-center gap-1.5 text-sm text-warn"
				>
					<InfoIcon size={16} aria-hidden />
					Head moved back to PS{movedBack}
				</p>
			)}
			{/* Tick, type, press: the message comes before the buttons. */}
			<div className="flex items-center justify-between gap-2">
				<label className="inline-flex min-h-10 cursor-pointer items-center gap-2.5 text-sm text-ink-soft">
					<input
						type="checkbox"
						data-testid="verdict-include"
						checked={checked}
						aria-controls={checked ? boxId : undefined}
						onChange={(e) => {
							if (!early()) setChecked(e.target.checked);
						}}
						className="h-4.5 w-4.5 accent-accent"
					/>
					Include a message
				</label>
				{view.toggle && <PreviewToggle {...view.toggleProps} />}
			</div>
			{checked && (
				<div id={boxId}>
					<textarea
						ref={editor}
						hidden={previewing}
						aria-label="Message"
						data-testid="verdict-message"
						placeholder="Message…"
						rows={3}
						value={draft.text}
						disabled={Boolean(off)}
						onChange={(e) => store.setText(e.target.value)}
						onKeyDown={onKeyDown}
						className="block max-h-80 min-h-20 w-full resize-none rounded-md border border-line-strong bg-raised px-3 py-2 text-sm leading-normal text-ink placeholder:text-faint focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
					/>
					{previewing && (
						<CommentPreview
							text={draft.text}
							{...view.previewProps}
							onKeyDown={onKeyDown}
							className="max-h-80 min-h-20"
						/>
					)}
				</div>
			)}
			{handing && (
				<NextLine
					attention={current}
					viewer={session.viewer}
					mode="review"
					value={line.value}
					onChange={line.onChange}
					people={people}
					error={
						(attention.isError && !attention.data) ||
						attention.data?.refreshFailed
							? "Couldn't read who has the turn"
							: null
					}
				/>
			)}
			<div className="grid grid-cols-3 gap-2 sm:flex sm:flex-wrap">
				{BUTTONS.map((b) => {
					const reason = reasonOf(b.event);
					// "Approve again on 0c1d2e3": the same diff, approved before.
					const reapprove = again && b.event === "APPROVE";
					const sha = commit.slice(0, 7);
					const label = reapprove
						? `Approve again on ${sha}`
						: since && b.event === "APPROVE"
							? `${b.label} ${sha}`
							: b.label;
					return (
						<Tooltip key={b.event} content={reason ?? tipOf(b.event)}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									data-testid={`verdict-${b.event.toLowerCase()}`}
									aria-label={label}
									// Focusable still, so its tip says why.
									aria-disabled={reason ? true : undefined}
									onClick={(e) => press(b.event, e.currentTarget)}
									className={`flex min-h-14 flex-col items-center justify-center gap-0.5 rounded-lg border px-2 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent motion-reduce:transition-none sm:min-h-11 sm:flex-row sm:gap-2 sm:px-4 ${reapprove ? "col-span-3 min-h-11 flex-row gap-2 sm:col-auto" : ""} ${b.className} aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
								>
									<b.icon size={16} />
									{reapprove ? (
										<span>
											Approve again on{" "}
											<span className="font-mono text-xs">{sha}</span>
										</span>
									) : (
										<>
											<span className="sm:hidden">{b.short}</span>
											<span className="hidden sm:inline">{b.label}</span>
											{since && b.event === "APPROVE" && (
												<span className="font-mono text-xs font-normal">
													{sha}
												</span>
											)}
										</>
									)}
								</button>
							)}
						</Tooltip>
					);
				})}
			</div>
		</section>
	);
}
