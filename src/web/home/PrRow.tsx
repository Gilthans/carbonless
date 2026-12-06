import {
	AlertIcon,
	BellIcon,
	CheckCircleIcon,
	CheckIcon,
	ClockIcon,
	CommentIcon,
	DotFillIcon,
	EyeIcon,
	FileDiffIcon,
	GitCommitIcon,
	GitMergeIcon,
	GitPullRequestClosedIcon,
	LinkExternalIcon,
	NoteIcon,
	PersonIcon,
	PinIcon,
	QuestionIcon,
	XCircleIcon,
	ZapIcon,
} from "@primer/octicons-react";
import { type ReactNode, useState } from "react";
import { reasonText } from "../../shared/attention";
import type {
	Coverage,
	HomeRow,
	Person,
	RowReview,
	SectionId,
} from "../../shared/home";
import { HolderAvatars } from "../attention/HolderAvatars";
import { Haloed, type HaloFit, haloSeed } from "../brand/AvatarHalo";
import { Meter } from "../files/ProgressBar";
import { fullDate, RelativeTime } from "../RelativeTime";
import { Spinner, SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { hashTint, TINTS } from "../threads/people";
import { safeHref } from "../ui";
import { useMedia } from "../useMedia";
import { leaveHome, prPath } from "./homeApi";

/** An icon (or a few) that means something: a tooltip and an accessible name. */
export function Sign(props: {
	label: string;
	/** The tooltip, when it should show more than `label` does. */
	tip?: ReactNode;
	className?: string;
	children: ReactNode;
	testId?: string;
	/**
	 * Takes focus, so a tap or the keyboard opens the tooltip: for signs
	 * whose tooltip says more than the icon (a snooze's full date).
	 */
	focusable?: boolean;
}) {
	return (
		<Tooltip content={props.tip ?? props.label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={props.label}
					data-testid={props.testId}
					tabIndex={props.focusable ? 0 : undefined}
					// Above the row's stretched link, so its tooltip shows on hover.
					className={`relative z-10 inline-flex shrink-0 items-center gap-1 rounded-sm focus-visible:outline-2 focus-visible:outline-accent ${props.className ?? ""}`}
				>
					{props.children}
				</span>
			)}
		</Tooltip>
	);
}

/**
 * A person's avatar; their initials on their tint while it loads or fails.
 * Petals in its square's corners (the logo's drop, CAR-407); the viewer's
 * own outside their accent ring; none where `halo` is false (chips).
 */
export function Avatar(props: {
	person: Person;
	me?: boolean;
	size?: number;
	halo?: false | HaloFit;
}) {
	const { login, avatarUrl } = props.person;
	const [failed, setFailed] = useState(false);
	const size = props.size ?? 18;
	const src = safeHref(avatarUrl);
	return (
		// The viewer's own: the petals start outside their accent "you" ring
		// (ring-2 ring-offset-1: 3px past the rim), never on it or the face.
		<Haloed
			size={size}
			seed={haloSeed(login)}
			off={props.halo === false}
			fit={props.me ? { ring: 3 } : props.halo || undefined}
		>
			<span
				data-testid={`avatar-${login}`}
				data-me={props.me || undefined}
				style={{ width: size, height: size }}
				className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full text-[9px] font-bold text-ink ${
					TINTS[hashTint(login)]?.fill
				} ${props.me ? "ring-2 ring-accent ring-offset-1 ring-offset-surface" : ""}`}
			>
				{src && !failed ? (
					<img
						src={src}
						alt=""
						width={size}
						height={size}
						onError={() => setFailed(true)}
					/>
				) : (
					<span aria-hidden>{login.slice(0, 2).toUpperCase()}</span>
				)}
			</span>
		</Haloed>
	);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Checks, review decision, open threads and author, each only when it applies. */
function StatusIcons(props: {
	row: HomeRow;
	section: SectionId;
	viewer: string;
}) {
	const { row, section } = props;
	// The viewer's own PR (Mine, or theirs in Your turn) leaves the author out.
	const mine =
		section === "mine" ||
		(section === "turn" && same(row.author.login, props.viewer));
	return (
		// Many signs wrap inside the Status column rather than spill.
		<span className="flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
			{row.state === "MERGED" && (
				<Sign label="Merged" className="text-done">
					<GitMergeIcon size={14} aria-hidden />
				</Sign>
			)}
			{row.state === "CLOSED" && (
				<Sign label="Closed" className="text-bad">
					<GitPullRequestClosedIcon size={14} aria-hidden />
				</Sign>
			)}
			{row.checks === "passing" && (
				<Sign label="Checks passing" className="text-ok">
					<CheckCircleIcon size={14} aria-hidden />
				</Sign>
			)}
			{row.checks === "failing" && (
				<Sign label="Checks failing" className="text-bad">
					<XCircleIcon size={14} aria-hidden />
				</Sign>
			)}
			{row.checks === "running" && (
				<Sign label="Checks running" className="text-warn">
					<DotFillIcon size={14} aria-hidden />
				</Sign>
			)}
			{row.decision === "approved" && (
				<Sign label="Approved" className="text-ok">
					<CheckIcon size={14} aria-hidden />
				</Sign>
			)}
			{row.decision === "changes-requested" && (
				<Sign label="Changes requested" className="text-bad">
					<FileDiffIcon size={14} aria-hidden />
				</Sign>
			)}
			{row.unresolvedThreads > 0 && (
				<Sign
					label={`${row.unresolvedThreads} unresolved ${row.unresolvedThreads === 1 ? "thread" : "threads"}`}
					className="text-warn tabular-nums"
				>
					<CommentIcon size={14} aria-hidden />
					{row.unresolvedThreads}
				</Sign>
			)}
			{!mine && (
				<Sign label={`Author: ${row.author.login}`}>
					<Avatar person={row.author} />
				</Sign>
			)}
		</span>
	);
}

/**
 * Who holds the turn (the attention set, CAR-47); nothing for a closed
 * PR. An answer without the set (from a server before it, still being
 * read again) spins: never an empty set that reads as "nobody".
 */
function HoldersCell({ row, viewer }: { row: HomeRow; viewer: string }) {
	if (row.state !== "OPEN") return null;
	if (!row.attention) {
		return (
			<span aria-busy="true" className="flex">
				<Spinner label="Loading turn" size={14} testId="holders-loading" />
			</span>
		);
	}
	const people = { [row.author.login]: row.author, ...row.people };
	// An open PR is never without a holder (the fold's invariant): an
	// answer with none still names the author, never "nobody".
	const holders =
		row.attention.holders.length > 0
			? row.attention.holders
			: [
					{
						login: row.author.login,
						kind: "nobody-else" as const,
						reason: reasonText("nobody-else"),
						since: null,
					},
				];
	return <HolderAvatars holders={holders} people={people} viewer={viewer} />;
}

/** In Your turn: the viewer's role on the PR, as an icon. */
function RoleIcon({ row, viewer }: { row: HomeRow; viewer: string }) {
	return same(row.author.login, viewer) ? (
		<Sign focusable label="Your PR" className="text-muted" testId="row-role">
			<PersonIcon size={14} aria-hidden />
		</Sign>
	) : (
		<Sign focusable label="Reviewing" className="text-muted" testId="row-role">
			<EyeIcon size={14} aria-hidden />
		</Sign>
	);
}

const UNIT_WORDS: Record<Coverage["unit"], [string, string]> = {
	lines: ["line", "lines"],
	clusters: ["cluster", "clusters"],
	files: ["file", "files"],
};

/** A review whose PR got commits past its patch set's head. */
function HeadMoved() {
	return (
		<Sign focusable label="New commits since your review" className="text-warn">
			<GitCommitIcon size={14} aria-hidden />
		</Sign>
	);
}

/**
 * A started review's coverage: a short bar and "37 / 120"; a muted "?"
 * when it couldn't be counted, never "0 / 0" nor a spinner that would
 * never stop (CAR-336, principle 8).
 */
function CoverageCell({ coverage }: { coverage: Coverage | null }) {
	if (!coverage) {
		return (
			<Sign
				focusable
				label="Coverage not counted"
				tip="Coverage not counted: commits not in crb's clone"
				className="text-muted"
			>
				<QuestionIcon size={14} aria-hidden />
			</Sign>
		);
	}
	const { done, total, unit } = coverage;
	const word = UNIT_WORDS[unit][total === 1 ? 0 : 1];
	const complete = total > 0 && done >= total;
	return (
		<Sign
			label={`${done} of ${total} ${word} reviewed`}
			className={`tabular-nums ${complete ? "text-ok" : ""}`}
		>
			<Meter
				counts={{ reviewed: done, crossedOff: 0, total }}
				className="h-1.5 w-10"
			/>
			{done} / {total}
		</Sign>
	);
}

/** "Thu" within the week, "Mon 3 Nov" further out: the snooze's date. */
function shortDate(iso: string, nowMs = Date.now()): string {
	const date = new Date(iso);
	const days = (date.getTime() - nowMs) / 86_400_000;
	return new Intl.DateTimeFormat(
		"en",
		days < 6
			? { weekday: "short" }
			: { weekday: "short", day: "numeric", month: "short" },
	).format(date);
}

/** Why a hidden row is hidden: its snooze date (a bolt when activity wakes it). */
function Reason({ row }: { row: HomeRow }) {
	const { snooze } = row.annotations;
	if (row.hidden === "snoozed" && snooze) {
		const full = fullDate(new Date(snooze.until));
		return (
			<Sign
				focusable
				label={`Snoozed until ${full}${snooze.wakeOnActivity ? ", or sooner on activity" : ""}`}
				className="rounded-full border border-edge bg-raised px-2 text-xs text-muted"
			>
				<ClockIcon size={12} aria-hidden />
				{shortDate(snooze.until)}
				{snooze.wakeOnActivity && <ZapIcon size={12} aria-hidden />}
			</Sign>
		);
	}
	return null;
}

/** The review a click on the PR's row opens: the only one, else the plain one. */
function mainReview(reviews: RowReview[]): RowReview | undefined {
	if (reviews.length === 1) return reviews[0];
	return reviews.find((r) => r.pinnedHead === null);
}

const byLastActed = (reviews: RowReview[]) =>
	[...reviews].sort(
		(a, b) => Date.parse(b.lastActedAt) - Date.parse(a.lastActedAt),
	);

const closedTip = (row: HomeRow) =>
	`${row.state === "MERGED" ? "Merged" : "Closed"}, nothing to review here. Open on GitHub`;

/** The row's title, a link over the whole row (`after:inset-0`). */
function TitleLink({ row }: { row: HomeRow }) {
	// A hidden row is dimmed: its title in ink-soft, regular weight.
	const tone = row.hidden
		? "font-normal text-ink-soft"
		: "font-medium text-ink";
	// Whole, wrapping inside the row: a long unbroken word breaks too.
	const linkClass = `${tone} min-w-0 [overflow-wrap:anywhere] rounded-sm after:absolute after:inset-0 after:content-[''] hover:text-link focus-visible:outline-2 focus-visible:outline-accent`;
	const inner = (
		<>
			<span className="mr-1.5 font-normal text-faint tabular-nums">
				#{row.number}
			</span>
			{row.title}
		</>
	);
	if (!row.openable) {
		return (
			<Tooltip content={closedTip(row)}>
				{(trigger) => (
					<a
						{...trigger}
						href={safeHref(row.url)}
						target="_blank"
						rel="noreferrer"
						className={linkClass}
					>
						{inner}
						<LinkExternalIcon
							size={12}
							aria-hidden
							className="ml-1.5 inline text-faint"
						/>
					</a>
				)}
			</Tooltip>
		);
	}
	const review = mainReview(row.reviews);
	return (
		<a
			href={review ? `/r/${review.id}` : prPath(row)}
			onClick={leaveHome}
			className={linkClass}
		>
			{inner}
		</a>
	);
}

/**
 * The row's columns from lg up (one line; below it a row stacks), shared
 * by the rows and the header that names them (ColumnHeader): the last
 * one ends at the row's right edge, the actions float over it.
 */
const COLUMNS = {
	repo: "lg:w-32 lg:shrink-0",
	title: "lg:flex-1",
	status: "lg:w-32 lg:shrink-0",
	turn: "lg:w-36 lg:shrink-0",
	coverage: "lg:w-36 lg:shrink-0",
	updated: "lg:w-28 lg:shrink-0 lg:justify-end",
} as const;
type Column = keyof typeof COLUMNS;

const COLUMN_TITLES: Record<Column, string> = {
	repo: "Repo",
	title: "Pull request",
	status: "Status",
	turn: "Turn",
	coverage: "Reviewed",
	updated: "Updated",
};

/**
 * The names of the rows' columns, over the page's lists: from lg up only,
 * where the rows are columns (a phone's stacked rows have nothing to line
 * up with). Its padding is a row's plus the list's border. Sticky, so it
 * names the columns of whichever section is in view.
 */
export function ColumnHeader() {
	// The rows' room for the touch "⋯" (PrRow).
	const touch = !useMedia("(hover: hover)");
	return (
		<div
			data-testid="home-columns"
			aria-hidden
			// Sticks at the top (under the Withdrawn banner: --top-bar): whichever
			// section is in view, its columns are named.
			className={`sticky top-[var(--top-bar,0px)] z-30 hidden items-center gap-x-3 border-b border-line bg-canvas px-[calc(0.75rem+1px)] py-1.5 text-xs font-bold tracking-[0.12em] text-faint uppercase lg:flex ${touch ? "pr-[calc(3rem+1px)]" : ""}`}
		>
			{(Object.keys(COLUMNS) as Column[]).map((c) => (
				<span key={c} data-col={c} className={`flex ${COLUMNS[c]}`}>
					{COLUMN_TITLES[c]}
				</span>
			))}
		</div>
	);
}

/** A row's cell of column `col`; below lg, an empty one takes no room. */
function Cell(props: {
	col: Column;
	children?: ReactNode;
	className?: string;
}) {
	return (
		<span
			data-col={props.col}
			className={`flex min-w-0 items-center max-lg:empty:hidden ${COLUMNS[props.col]} ${props.className ?? ""}`}
		>
			{props.children}
		</span>
	);
}

/**
 * One PR: repo, number and title, pills, status icons, turn, coverage and
 * age, in columns from lg up; stacked below (title; repo and the rest). A
 * hidden row is dimmed and carries its reason; its Wake up is among the
 * actions, which float over the row's end. A row whose details are old
 * (HomeRow.stale, CAR-415) is greyed and busy while its repo's read is
 * out (its repo chip spins), and marked "Not refreshed" if it ended
 * without it; its values still show (they're real, just old).
 */
export function PrRow(props: {
	row: HomeRow;
	section: SectionId;
	viewer: string;
	actions?: ReactNode;
}) {
	const { row, section, viewer } = props;
	const hidden = row.hidden !== null;
	const single = row.reviews.length === 1 ? row.reviews[0] : undefined;
	const subs = row.reviews.length > 1 ? byLastActed(row.reviews) : [];
	// On touch the actions' "⋯" floats at the row's top right: room for it
	// at the title line's end (stacked), or the row's (one line). With a
	// mouse, stacked, the floating bar sits at the title line's end: the
	// line is as tall as the bar (taller for a coarse pointer's 40px
	// buttons), so it never reaches the age below; in columns, the row is.
	const touch = !useMedia("(hover: hover)");
	const refreshing = row.stale === "refreshing";
	// Greyed: its content, never the <li> (an opacity there would make the
	// row a stacking context, and its actions' popovers fall under later
	// rows) nor the actions.
	const dim = refreshing ? "opacity-50" : "";
	// The dimmed meta is a stacking context above the title link's
	// stretched overlay: its plain area lets clicks through to the link
	// (the row opens), its signs (z-10) still take theirs.
	const dimMeta = refreshing
		? "opacity-50 pointer-events-none [&_.z-10]:pointer-events-auto"
		: "";
	return (
		<>
			<li
				data-testid={hidden ? "home-row-hidden" : "home-row"}
				// Its repo, for the page's spans (src/web/trace/milestones.ts).
				data-repo={`${row.owner}/${row.repo}`}
				data-stale={row.stale}
				aria-busy={refreshing || undefined}
				className={`group relative flex min-h-11 flex-wrap any-pointer-coarse:min-h-12 items-center gap-x-3 gap-y-1 border-t border-line px-3 py-2 text-sm first:border-t-0 hover:bg-raised focus-within:bg-raised lg:flex-nowrap ${touch ? "lg:pr-12" : ""}`}
			>
				{refreshing && (
					// Laid over the row's start padding: showing it moves nothing,
					// and it turns beside the row however far the page scrolled.
					// A labelled sign (role img), not a Spinner's live region: the
					// <li>'s aria-busy says it, once per row is enough.
					<Sign
						label="Refreshing"
						testId="row-refreshing"
						className="absolute! top-1/2 left-0.5 -translate-y-1/2"
					>
						<SpinnerIcon size={10} />
					</Sign>
				)}
				<span
					data-col="repo"
					className={`order-2 max-w-[40%] min-w-0 truncate text-xs text-muted lg:order-none lg:max-w-none lg:text-sm ${COLUMNS.repo} ${dim}`}
				>
					{row.owner}/{row.repo}
				</span>
				<span
					data-col="title"
					className={`order-1 flex min-w-0 basis-full flex-col justify-center gap-0.5 lg:order-none lg:basis-auto ${COLUMNS.title} ${touch ? "max-lg:pr-8" : ""} ${dim}`}
				>
					<span
						className={`flex min-w-0 items-center gap-2 ${touch ? "" : "max-lg:min-h-8 max-lg:any-pointer-coarse:min-h-12"}`}
					>
						{section === "turn" && <RoleIcon row={row} viewer={viewer} />}
						<TitleLink row={row} />
						{row.draft && (
							<span className="shrink-0 rounded-full bg-overlay px-1.5 text-xs font-semibold text-muted">
								Draft
							</span>
						)}
						{row.stale === "unrefreshed" && (
							<Sign
								focusable
								label="Not refreshed"
								// A 40px target around the 12px icon, so a tap opens its tooltip.
								className="text-warn after:absolute after:-inset-[14px] after:content-['']"
								testId="row-unrefreshed"
							>
								<AlertIcon size={12} aria-hidden />
							</Sign>
						)}
						{row.woke && (
							<Sign
								focusable
								label={`Woke: ${row.woke.by}`}
								className="text-warn"
							>
								<BellIcon size={12} aria-hidden />
							</Sign>
						)}
					</span>
					{row.annotations.note && (
						// Under the title (owner, 2026-10-31), one line at most; the
						// whole note, its lines kept, in the tooltip (hover, focus, tap).
						<span
							data-testid="row-note"
							className="flex min-w-0 truncate text-xs leading-4 text-muted"
						>
							<Sign
								focusable
								label={`Note: ${row.annotations.note}`}
								tip={
									<span className="whitespace-pre-line">
										Note: {row.annotations.note}
									</span>
								}
								className="max-w-full min-w-0 gap-1"
							>
								<NoteIcon size={12} aria-hidden className="shrink-0" />
								<span data-note-text className="truncate">
									{row.annotations.note}
								</span>
							</Sign>
						</span>
					)}
				</span>
				<span
					data-testid="row-meta"
					// Wraps while stacked: a started row's icons, turn, coverage and
					// age are wider than 360px.
					className={`order-3 flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs text-muted lg:order-none lg:flex-none lg:flex-nowrap lg:justify-start lg:text-sm ${dimMeta}`}
				>
					<Cell col="status">
						<StatusIcons row={row} section={section} viewer={viewer} />
					</Cell>
					<Cell col="turn">
						{hidden ? (
							<Reason row={row} />
						) : (
							<HoldersCell row={row} viewer={viewer} />
						)}
					</Cell>
					<Cell col="coverage" className="gap-1.5">
						{single?.headMoved && <HeadMoved />}
						{single && <CoverageCell coverage={single.coverage} />}
					</Cell>
					<Cell col="updated">
						<span className="relative z-10 shrink-0 whitespace-nowrap">
							<RelativeTime iso={row.updatedAt} />
						</span>
					</Cell>
				</span>
				{props.actions}
			</li>
			{/* Sub-rows stay at full strength while the row is greyed: their
			    coverage comes from the review refs, never old. */}
			{subs.map((review) => (
				<SubRow key={review.id} review={review} />
			))}
		</>
	);
}

/** One of a PR's several started reviews, under its row. */
function SubRow({ review }: { review: RowReview }) {
	// The PR row's room for the touch "⋯", so the columns line up.
	const touch = !useMedia("(hover: hover)");
	return (
		<li
			data-testid="home-subrow"
			className={`relative flex min-h-10 items-center gap-3 py-1 pr-3 pl-8 text-xs text-muted hover:bg-raised focus-within:bg-raised lg:pl-38 lg:text-sm ${touch ? "lg:pr-12" : ""}`}
		>
			<a
				href={`/r/${review.id}`}
				onClick={leaveHome}
				className="flex min-w-0 items-center gap-1.5 rounded-sm text-ink-soft after:absolute after:inset-0 after:content-[''] hover:text-link focus-visible:outline-2 focus-visible:outline-accent"
			>
				{review.pinnedHead ? (
					<Sign label={`Pinned head ${review.label}`}>
						<PinIcon size={12} aria-hidden />
						<span className="font-mono">{review.label}</span>
					</Sign>
				) : (
					review.label
				)}
			</a>
			{/* Under the PR row's Reviewed and Updated columns. */}
			<span className="ml-auto flex items-center gap-3">
				<Cell col="coverage" className="gap-1.5">
					{review.headMoved && <HeadMoved />}
					<CoverageCell coverage={review.coverage} />
				</Cell>
				<Cell col="updated">
					<span className="relative z-10 whitespace-nowrap">
						<RelativeTime iso={review.lastActedAt} />
					</span>
				</Cell>
			</span>
		</li>
	);
}
