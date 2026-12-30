import {
	AlertIcon,
	CheckCircleIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	HistoryIcon,
	type Icon,
	PersonIcon,
	PinIcon,
	SparkleFillIcon,
} from "@primer/octicons-react";
import {
	Component,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useRef,
} from "react";
import { AgentFace } from "../agent/AgentFace";
import { RelativeTime } from "../RelativeTime";
import { SkeletonBar, Spinner, SpinnerIcon } from "../Spinner";
import { Tooltip, TooltipPath } from "../Tooltip";
import { Avatar } from "../threads/people";
import { ResolveButton } from "../threads/ResolveButton";
import type { ThreadsCount } from "./FileTree";
import type { SidebarState } from "./sidebarState";
import {
	type Blurb as BlurbData,
	type LastSpeaker,
	listedRows,
	type PanelRow,
	shownKey,
} from "./threadRows";

/** What a row's speaker icon says. */
function speakerText(last: LastSpeaker): string {
	if (last.kind === "agent") return last.by === "ai" ? "the agent" : "you";
	return last.login || "unknown";
}

/** The row's speaker: their avatar on GitHub; you or the agent in an AI conversation. */
function Speaker({ last }: { last: LastSpeaker }) {
	if (last.kind === "person") {
		return <Avatar login={last.login} url={last.avatarUrl} size={16} />;
	}
	return last.by === "ai" ? (
		<AgentFace size={16} speaker className="text-agent-ink" />
	) : (
		<PersonIcon
			size={16}
			aria-hidden
			data-speaker="human"
			className="shrink-0 text-muted"
		/>
	);
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirName = (path: string) =>
	path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

/** The row's cues, as words for its name and tooltip. */
function cuesOf(row: PanelRow): { key: string; text: string }[] {
	const cues: { key: string; text: string }[] = [];
	if (row.yourTurn) cues.push({ key: "your-turn", text: "your turn" });
	// A conversation resolved with its GitHub thread may still wait.
	if (row.waiting && (row.conversations || !row.resolved))
		cues.push({ key: "waiting", text: "waiting for the agent" });
	if (row.unread) cues.push({ key: "unread", text: "new agent message" });
	if (row.outdated) cues.push({ key: "outdated", text: "outdated" });
	if (row.moved) cues.push({ key: "moved", text: "moved by you" });
	if (row.resolved) cues.push({ key: "resolved", text: "resolved" });
	if (row.conversationsPending)
		cues.push({ key: "pending", text: "loading agent conversations" });
	return cues;
}

/** An agent conversation's cues: something new, or a question it waits on. */
function AgentCues({ row }: { row: PanelRow }) {
	return (
		<>
			{row.waiting && (
				<span
					aria-hidden
					data-cue="waiting"
					className="h-2 w-2 shrink-0 rounded-full bg-warn"
				/>
			)}
			{row.unread && (
				<span
					aria-hidden
					data-cue="unread"
					className="h-2 w-2 shrink-0 rounded-full bg-accent"
				/>
			)}
		</>
	);
}

/**
 * A People row's agent conversation (CAR-641): the agent's sparkle and the
 * conversation's start, one line, with its own cues; it opens the thread
 * with that conversation open. Beside the row's button, never inside it.
 */
function ConversationLine(props: {
	row: PanelRow;
	conversation: PanelRow;
	onJump: (row: PanelRow) => void;
}) {
	const { row, conversation } = props;
	const text =
		(conversation.blurb.kind === "text" && conversation.blurb.text) ||
		"No messages yet";
	const cues = [
		...(conversation.waiting ? ["waiting for the agent"] : []),
		...(conversation.unread ? ["new agent message"] : []),
		...(conversation.resolved ? ["resolved"] : []),
	];
	return (
		<Tooltip
			content={["Agent conversation", ...cues].join(", ")}
			lazy
			describe={false}
		>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					data-testid="threads-row-agent"
					data-conversation={conversation.id}
					data-resolved={conversation.resolved || undefined}
					aria-label={[`Agent conversation: ${text}`, ...cues].join(", ")}
					onClick={() => props.onJump({ ...row, focus: conversation.focus })}
					className={`flex w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 pr-1 pl-[1.625rem] text-left text-xs text-muted hover:bg-agent hover:text-ink focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:min-h-10 ${
						// A resolved row is muted whole already.
						conversation.resolved && !row.resolved
							? "opacity-60 hover:opacity-100"
							: ""
					}`}
				>
					<SparkleFillIcon
						size={12}
						aria-hidden
						className="shrink-0 text-agent-ink"
					/>
					<span className="min-w-0 flex-1 truncate">{text}</span>
					<AgentCues row={conversation} />
					{conversation.resolved && !row.resolved && (
						<CheckCircleIcon
							size={12}
							aria-hidden
							data-cue="resolved"
							className="shrink-0 text-ok"
						/>
					)}
				</button>
			)}
		</Tooltip>
	);
}

/**
 * A row's second line: what the conversation is about (the start of its
 * first comment, cut to the width); a bar while it is still read, never a
 * blank; why there is none when GitHub has it gone.
 */
function Blurb(props: { id: string; blurb: BlurbData }) {
	const { blurb } = props;
	if (blurb.kind === "loading") {
		return (
			<span
				id={props.id}
				data-testid="threads-row-blurb-loading"
				className="flex h-4 items-center pl-[1.375rem]"
			>
				<span className="sr-only">Loading</span>
				<SkeletonBar className="w-2/3" />
			</span>
		);
	}
	if (blurb.kind === "failed") {
		return (
			<span
				id={props.id}
				data-testid="threads-row-blurb-failed"
				className="flex h-4 items-center gap-1 pl-[1.375rem] text-xs text-bad"
			>
				<AlertIcon size={12} aria-hidden />
				Couldn't load
			</span>
		);
	}
	return (
		<span
			id={props.id}
			data-testid="threads-row-blurb"
			className={`block truncate pl-[1.375rem] text-xs text-muted ${
				blurb.kind === "unavailable" ? "italic" : ""
			}`}
		>
			{blurb.text}
		</span>
	);
}

/** What scrolls `el`; null when not laid out (the phone's sheet closed). */
function scrollerOf(el: HTMLElement): HTMLElement | null {
	let scroller = el.parentElement;
	while (
		scroller &&
		scroller !== document.body &&
		!/auto|scroll/.test(getComputedStyle(scroller).overflowY)
	) {
		scroller = scroller.parentElement;
	}
	return !scroller || scroller === document.body || scroller.clientHeight === 0
		? null
		: scroller;
}

/**
 * Keeps the row under the pointer (or holding the focus) where it is when
 * the agent's conversations arrive: they add lines to rows and may sort
 * them anew, once, and a press on its way must not land on another row.
 * As far as the panel can scroll. A class: only getSnapshotBeforeUpdate
 * sees the rows before the change.
 */
class KeepRow extends Component<{
	panel: RefObject<HTMLElement | null>;
	pending: boolean;
	children: ReactNode;
}> {
	override getSnapshotBeforeUpdate(was: { pending: boolean }) {
		if (!was.pending || this.props.pending) return null;
		const rowAt = (state: string) =>
			this.props.panel.current?.querySelector<HTMLElement>(
				`[data-testid="threads-row"]:${state}`,
			);
		const row = rowAt("hover") ?? rowAt("focus-within");
		return row ? { row, top: row.getBoundingClientRect().top } : null;
	}
	override componentDidUpdate(
		_props: unknown,
		_state: unknown,
		kept: { row: HTMLElement; top: number } | null,
	) {
		if (!kept?.row.isConnected) return;
		const scroller = scrollerOf(kept.row);
		if (scroller)
			scroller.scrollTop += kept.row.getBoundingClientRect().top - kept.top;
	}
	override render() {
		return this.props.children;
	}
}

/**
 * Brings `el` into view in the scroller that holds it (the tree's column,
 * or the phone's sheet), below the tabs bar stuck at its top; the page
 * itself never scrolls for it (the card's scroll is the page's).
 */
function revealInPanel(el: HTMLElement) {
	const scroller = scrollerOf(el);
	if (!scroller) return;
	const box = scroller.getBoundingClientRect();
	const bar = el.closest('[role="tabpanel"]')?.previousElementSibling;
	const top =
		bar instanceof HTMLElement && getComputedStyle(bar).position === "sticky"
			? Math.max(box.top, bar.getBoundingClientRect().bottom)
			: box.top;
	const r = el.getBoundingClientRect();
	if (r.top < top) scroller.scrollTop -= top - r.top;
	else if (r.bottom > box.bottom) scroller.scrollTop += r.bottom - box.bottom;
}

/**
 * One conversation: who spoke last, where it is (the file name prominent,
 * its folder muted and cut from the left), small cues, and when it last
 * moved. The row goes to the thread in Files changed; the date beside it
 * has its own exact-time tooltip. A GitHub thread's agent conversations
 * are lines under it, each with its own cues.
 */
function Row(props: {
	row: PanelRow;
	/** The current row (j/k, or the last picked). */
	current: boolean;
	onJump: (row: PanelRow) => void;
}) {
	const { row, current } = props;
	const where = `${row.path}${row.line === null ? "" : `:${row.line}`}`;
	const cues = cuesOf(row);
	const by = speakerText(row.last);
	const label = [where, `last by ${by}`, ...cues.map((c) => c.text)].join(", ");
	const dir = dirName(row.path);
	const blurbId = useId();
	return (
		<li
			data-testid="threads-row"
			data-key={row.key}
			data-resolved={row.resolved || undefined}
			aria-busy={row.conversationsPending}
			className={`min-w-0 rounded-md hover:bg-overlay ${
				row.resolved ? "opacity-60 hover:opacity-100" : ""
			} ${
				current ? "bg-accent/12 shadow-[inset_2px_0_0_var(--color-accent)]" : ""
			}`}
		>
			<div className="relative flex min-w-0 items-start gap-1 pr-1">
				<Tooltip
					content={
						<>
							<span className="block font-mono text-[0.8125rem] font-semibold text-ink [overflow-wrap:anywhere]">
								<TooltipPath>{where}</TooltipPath>
							</span>
							<span className="block text-muted">Last by {by}</span>
							{cues.length > 0 && (
								<span className="block text-muted">
									{cues.map((c) => c.text).join(", ")}
								</span>
							)}
						</>
					}
					lazy
					describe={false}
				>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label={label}
							aria-current={current ? "true" : undefined}
							onClick={() => props.onJump(row)}
							// Its area covers all but the agent's lines: a tap on the date (which
							// takes no taps on touch) goes to the thread too.
							aria-describedby={blurbId}
							className="flex min-w-0 flex-1 flex-col rounded-md py-0.5 pl-1 text-left text-sm text-ink-soft after:absolute after:inset-0 after:rounded-md focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:min-h-10 pointer-coarse:justify-center"
						>
							<span className="flex min-w-0 items-center gap-1.5">
								<Speaker last={row.last} />
								<span
									data-testid="threads-row-name"
									className="shrink-0 truncate font-mono text-[0.8125rem] text-ink max-w-[70%]"
								>
									{fileName(row.path)}
									{row.line !== null && (
										<span className="text-muted">:{row.line}</span>
									)}
								</span>
								{/* The folder, cut from the left: its end is what tells files apart. */}
								<span className="min-w-0 flex-1 truncate text-left font-mono text-xs text-faint [direction:rtl]">
									<bdi>{dir}</bdi>
								</span>
								{/* Left of the other cues: as it goes, none of them moves. */}
								{row.conversationsPending && <SpinnerIcon size={12} />}
								{row.yourTurn && (
									<span
										aria-hidden
										data-cue="your-turn"
										className="h-2 w-2 shrink-0 rounded-full bg-warn"
									/>
								)}
								{/* A People row's are on its conversations' lines. */}
								{!row.conversations && (
									<AgentCues
										row={{ ...row, waiting: row.waiting && !row.resolved }}
									/>
								)}
								{row.outdated && (
									<HistoryIcon
										size={12}
										aria-hidden
										data-cue="outdated"
										className="shrink-0 text-muted"
									/>
								)}
								{row.moved && (
									<PinIcon
										size={12}
										aria-hidden
										data-cue="moved"
										className="shrink-0 text-muted"
									/>
								)}
								{row.resolved && (
									<CheckCircleIcon
										size={12}
										aria-hidden
										data-cue="resolved"
										className="shrink-0 text-ok"
									/>
								)}
							</span>
							<Blurb id={blurbId} blurb={row.blurb} />
						</button>
					)}
				</Tooltip>
				{/* Above the row's area with a mouse (its exact date on hover and
			    focus); on touch a tap goes through it to the thread. */}
				<RelativeTime
					iso={row.at}
					className="relative z-[1] shrink-0 py-0.5 text-xs text-muted tabular-nums pointer-coarse:pointer-events-none"
				/>
				{/* A review thread's Resolve, above the row's area: one click,
			    without going to the thread first (CAR-525). */}
				{row.thread && (
					<span className="relative z-[1] flex shrink-0 self-center">
						<ResolveButton thread={row.thread} inline />
					</span>
				)}
			</div>
			{row.conversations?.map((c) => (
				<ConversationLine
					key={c.key}
					row={row}
					conversation={c}
					onJump={props.onJump}
				/>
			))}
		</li>
	);
}

/**
 * A region: its header (icon, label, count, chevron) folds it. While its
 * conversations load the count is a spinner, never 0 or an empty list
 * (principle 8); so it is over People's rows while the agent's
 * conversations load, as one may bring a resolved thread back. A failure
 * says so in the count's place.
 */
function Region(props: {
	label: string;
	icon: Icon;
	testId: string;
	/** All its conversations, resolved too; null while loading. */
	rows: PanelRow[] | null;
	error: boolean;
	folded: boolean;
	onFold: (folded: boolean) => void;
	showResolved: boolean;
	current: string | null;
	onJump: (row: PanelRow) => void;
}) {
	const body = useId();
	const { icon: RegionIcon } = props;
	const listed =
		props.rows === null ? null : listedRows(props.rows, props.showResolved);
	const loading =
		listed === null
			? !props.error
			: (props.rows ?? []).some((r) => r.conversationsPending);
	const Chevron = props.folded ? ChevronRightIcon : ChevronDownIcon;
	return (
		<section
			aria-label={props.label}
			aria-busy={loading || undefined}
			data-testid={props.testId}
		>
			<h3 className="m-0">
				<button
					type="button"
					aria-label={`${props.label}, ${
						loading
							? "loading"
							: listed !== null
								? listed.length
								: "couldn't load"
					}`}
					aria-expanded={!props.folded}
					aria-controls={body}
					onClick={() => props.onFold(!props.folded)}
					className="flex w-full items-center gap-1.5 rounded-md bg-band px-1 py-0.5 text-left text-xs font-semibold text-muted hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:min-h-10"
				>
					<Chevron size={16} aria-hidden className="shrink-0 text-faint" />
					<RegionIcon size={14} aria-hidden className="shrink-0" />
					<span className="flex-1">{props.label}</span>
					{loading ? (
						<Spinner label={`Loading ${props.label}`} size={12} />
					) : listed !== null ? (
						<span data-testid="threads-count" className="tabular-nums">
							{listed.length}
						</span>
					) : (
						<span
							role="img"
							aria-label="Couldn't load"
							className="flex items-center text-bad"
						>
							<AlertIcon size={12} aria-hidden />
						</span>
					)}
				</button>
			</h3>
			<div id={body} hidden={props.folded}>
				{!props.folded && listed !== null && listed.length > 0 && (
					<ul className="mt-0.5 mb-1">
						{listed.map((row) => (
							<Row
								key={row.key}
								row={row}
								current={row.key === props.current}
								onJump={props.onJump}
							/>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

/**
 * The tree's Threads tab: every conversation on the PR, in two regions,
 * People (GitHub's review threads) and AI (the reviewer's agent threads),
 * newest activity first, each once: an agent conversation on a listed
 * GitHub thread is a line on that thread's row (mergeConversations).
 * Resolved ones are listed only with the toolbar's Show resolved, or
 * while a conversation on them is unread or waiting; nothing else is ever
 * left out, and this panel changes nothing about what is reviewed.
 */
export function ThreadsPanel(props: {
	/** GitHub's threads as rows; null while they load. */
	people: PanelRow[] | null;
	peopleError: boolean;
	/** The agent conversations as rows; null while they load. */
	ai: PanelRow[] | null;
	aiError: boolean;
	state: SidebarState;
	onState: (change: Partial<SidebarState>) => void;
	/** The current row's key (j/k, or the last picked); null: none yet. */
	current?: string | null;
	/**
	 * Where the panel shows (the column, the sheet open or closed): a
	 * change brings the current row back into view.
	 */
	shown?: string;
	onJump: (row: PanelRow) => void;
}) {
	const { state } = props;
	const panel = useRef<HTMLDivElement>(null);
	const current = shownKey(
		[...(props.people ?? []), ...(props.ai ?? [])],
		props.current ?? null,
	);
	// The current row in view in the panel, if it isn't: once it's current,
	// and whenever the list around it or the panel itself shows anew (a
	// region unfolds, resolved rows show, the sheet opens). A frame later:
	// the sheet opens after its contents' effects.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the folds, the toggle and where it shows are when to look again.
	useEffect(() => {
		if (current === null) return;
		const frame = requestAnimationFrame(() => {
			const rows = panel.current?.querySelectorAll<HTMLElement>(
				'[data-testid="threads-row"]',
			);
			const el = [...(rows ?? [])].find((r) => r.dataset.key === current);
			if (el) revealInPanel(el);
		});
		return () => cancelAnimationFrame(frame);
	}, [
		current,
		state.peopleFolded,
		state.aiFolded,
		state.showResolved,
		props.shown,
	]);
	return (
		<KeepRow
			panel={panel}
			pending={(props.people ?? []).some((r) => r.conversationsPending)}
		>
			<div ref={panel} data-testid="threads-panel" className="space-y-1">
				<Region
					label="People"
					icon={PersonIcon}
					testId="threads-people"
					rows={props.people}
					error={props.peopleError}
					folded={state.peopleFolded}
					onFold={(peopleFolded) => props.onState({ peopleFolded })}
					showResolved={state.showResolved}
					current={current}
					onJump={props.onJump}
				/>
				<Region
					label="AI"
					icon={SparkleFillIcon}
					testId="threads-ai"
					rows={props.ai}
					error={props.aiError}
					folded={state.aiFolded}
					onFold={(aiFolded) => props.onState({ aiFolded })}
					showResolved={state.showResolved}
					current={current}
					onJump={props.onJump}
				/>
			</div>
		</KeepRow>
	);
}

/**
 * What the Threads tab says: how many conversations are open (unresolved)
 * across both regions; a failed region, by name, over any count (a count
 * missing a region would read as complete); loading while either still is.
 */
export function threadsCount(
	people: PanelRow[] | null,
	ai: PanelRow[] | null,
	failed: { people: boolean; ai: boolean },
): ThreadsCount {
	const what = [
		...(failed.people ? ["People"] : []),
		...(failed.ai ? ["AI"] : []),
	];
	if (what.length > 0) return { state: "failed", what: what.join(" and ") };
	if (people === null || ai === null) return { state: "loading" };
	return {
		state: "open",
		n: [...people, ...ai].filter((r) => !r.resolved).length,
	};
}

/** The Threads tab's toggle: resolved conversations listed too (muted), or not. */
export function ShowResolvedToggle(props: {
	on: boolean;
	onChange: (on: boolean) => void;
}) {
	return (
		<Tooltip content="Show resolved" describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label="Show resolved"
					aria-pressed={props.on}
					data-testid="show-resolved"
					onClick={() => props.onChange(!props.on)}
					className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none pointer-coarse:h-10 pointer-coarse:w-10 ${
						props.on ? "bg-ok/15 text-ok" : "text-muted hover:text-ink"
					}`}
				>
					<CheckCircleIcon size={16} aria-hidden />
				</button>
			)}
		</Tooltip>
	);
}
