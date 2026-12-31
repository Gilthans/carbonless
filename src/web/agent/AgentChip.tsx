import { PlugIcon, SparkleFillIcon } from "@primer/octicons-react";
import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import type { AgentStatus } from "../../shared/agent";
import {
	ApiError,
	overviewQuery,
	REVIEW_KEY,
	rereadPreset,
	sessionQuery,
	snapshotKey,
	triageQuery,
} from "../api";
import { CHAPTERS_KEY } from "../chapters/api";
import { layoutMoved } from "../files/useLayoutEdit";
import { GLOSSARY_KEY } from "../glossary/api";
import { plural } from "../overview/parts";
import { relativeTime } from "../RelativeTime";
import { SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { AgentChipHalo } from "./AgentFace";
import { agentStatusQuery, agentThreadsQuery, useAgentOn } from "./api";
import {
	closeReviewDrawer,
	isReviewDrawerOpen,
	openReviewDrawer,
	useReviewDrawerOpen,
} from "./drawerStore";
import { useReviewConversation } from "./reviewConversation";
import { openAgentSetupOver, setAgentSetupTab } from "./setupStore";
import { unseenMessages } from "./threadAgent";

/**
 * Spawned (not joined) and the runner not up yet: starting when an agent is
 * configured, an error when none is (nothing will ever start).
 */
function spawnGap(status: AgentStatus): "starting" | "unconfigured" | null {
	if (status.joined || !status.spawned || status.state !== "off") return null;
	return status.configured ? "starting" : "unconfigured";
}

/** The status dot's colour: muted off or elsewhere, yellow on its way or busy, green ready, red failing. */
export function agentDot(status: AgentStatus): string {
	const gap = spawnGap(status);
	if (status.state === "error" || status.error || gap === "unconfigured")
		return "bg-bad";
	if (status.state === "ready") return "bg-ok";
	if (
		gap === "starting" ||
		status.state === "starting" ||
		status.state === "busy" ||
		status.state === "reconnecting" ||
		status.state === "away"
	)
		return "bg-warn";
	return "bg-unreviewed";
}

/** What the chip's tooltip says of the status; `now` for an away session's "since". */
export function agentTip(
	status: AgentStatus,
	now: number = Date.now(),
): string {
	const who = status.agent
		? `${status.agent.name}${status.agent.version ? ` ${status.agent.version}` : ""}`
		: "";
	if (status.error) return status.error;
	if (status.via === "mcp" && status.joined) {
		const name = status.joined.name;
		if (status.state === "busy") return `${name} · answering`;
		if (status.state === "reconnecting") return `${name} · reconnecting`;
		if (status.state === "away") {
			return status.seen
				? `${name} · away · ${relativeTime(new Date(status.seen), now)}`
				: `${name} · away`;
		}
		return `${name} · listening`;
	}
	const gap = spawnGap(status);
	if (gap === "unconfigured") return "No agent configured";
	if (gap === "starting") return who ? `${who} · starting` : "Starting";
	switch (status.state) {
		case "off":
			return status.configured
				? "No agent · spawn or invite"
				: "No agent · set one up";
		case "starting":
			return who ? `${who} · starting` : "Starting";
		case "busy": {
			const n = Math.max(1, status.waiting);
			const doing = `answering ${plural(n, "thread")}`;
			return who ? `${who} · ${doing}` : doing;
		}
		case "elsewhere":
			return status.elsewhere
				? `answered by the server on :${status.elsewhere}`
				: "answered by another server";
		case "error":
			return "The agent failed";
		case "reconnecting":
			return who ? `${who} · reconnecting` : "Reconnecting";
		default:
			return who || "Ready";
	}
}

/** The commits the triage was last read for, over the review's pages coming and going (Home and back). */
const triageCommits = new WeakMap<QueryClient, string>();

/**
 * Keeps the agent threads in step with the status: whenever its state
 * (or when it last changed), the thread being answered or the waiting count
 * moves, the threads are read again (a reply landed, a question was taken
 * up). So are threads read at another revision than the status names
 * (CAR-552): the first status is no change, so a reply stored between
 * the page's first threads read and its first status read would
 * otherwise wait for the status to move again, which may be never.
 */
function useAgentSync(
	client: QueryClient,
	status: AgentStatus | undefined,
): void {
	// The revision the threads on the page were read at (absent before
	// the first read, and once the page wrote them itself).
	const readRev = useQuery({
		...agentThreadsQuery,
		enabled: false,
		select: (d) => d.revision,
	}).data;
	// `since` moves on every state change: a turn that began and ended
	// between two polls still shows. `threadsRev` moves on every stored
	// write: on a server showing `elsewhere`, the holder's turns move
	// nothing else (a question it took and answered between two polls,
	// or two answers folded into one render, leaves `waiting` as it was).
	const turn = status
		? `${status.state}|${status.since}|${status.answering?.thread ?? ""}|${status.waiting}`
		: undefined;
	const statusRev = status?.threadsRev;
	const last = useRef<{ turn: string; rev: string | undefined }>(undefined);
	// The (status, read) revision pair already read again for: once per
	// mismatch, forgotten once the two agree (a mismatch that comes back
	// reads again).
	const behind = useRef("");
	useEffect(() => {
		let read = false;
		if (turn !== undefined) {
			const was = last.current;
			last.current = { turn, rev: statusRev };
			if (was && turn !== was.turn) read = true;
			// A new revision, unless the threads were already read at it
			// (a read that landed newer than the status it followed).
			else if (
				was &&
				statusRev !== was.rev &&
				(statusRev === undefined || statusRev !== readRev)
			) {
				read = true;
			}
		}
		if (statusRev !== undefined && readRev !== undefined) {
			if (statusRev === readRev) behind.current = "";
			else if (`${statusRev}|${readRev}` !== behind.current) {
				behind.current = `${statusRev}|${readRev}`;
				read = true;
			}
		}
		if (!read) return;
		void client.invalidateQueries({
			queryKey: agentThreadsQuery.queryKey,
			exact: true,
		});
	}, [turn, statusRev, readRev, client]);
	// The glossary's revision (CAR-335): the agent's define or forget, or a
	// write from another tab, reads the glossary again.
	const glossaryRev = status?.glossaryRev;
	const lastRev = useRef(glossaryRev);
	useEffect(() => {
		if (glossaryRev === undefined || glossaryRev === lastRev.current) return;
		const first = lastRev.current === undefined;
		lastRev.current = glossaryRev;
		if (first) return;
		void client.invalidateQueries({ queryKey: GLOSSARY_KEY, exact: true });
	}, [glossaryRev, client]);
	// The chapters ref's tip (CAR-537): the agent's chapters writes, or a
	// write from another tab, read the split again. Its first value is not
	// a change. A read already on its way (the key moved with the tip) is
	// kept, not cancelled.
	const chaptersRev = status?.chaptersRev;
	const lastChapters = useRef(chaptersRev);
	useEffect(() => {
		if (chaptersRev === undefined || chaptersRev === lastChapters.current)
			return;
		const first = lastChapters.current === undefined;
		lastChapters.current = chaptersRev;
		if (first) return;
		void client.invalidateQueries(
			{ queryKey: CHAPTERS_KEY },
			{ cancelRefetch: false },
		);
	}, [chaptersRev, client]);
	// The triage ref's tip (CAR-604), as threadsRev: while it isn't the one
	// the triage was read at (the agent stored, another tab wrote, an older
	// answer landed last), the triage is read again, once per mismatch.
	const triageRev = status?.triageRev;
	const triageRead = useQuery({
		...triageQuery,
		enabled: false,
		select: (view) => view.rev,
	}).data;
	const triageBehind = useRef("");
	useEffect(() => {
		if (triageRev === undefined || triageRead === undefined) return;
		const pair = triageRev === triageRead ? "" : `${triageRev}|${triageRead}`;
		const again = pair !== "" && pair !== triageBehind.current;
		triageBehind.current = pair;
		if (!again) return;
		void client.invalidateQueries({
			queryKey: triageQuery.queryKey,
			exact: true,
		});
		void rereadPreset(client);
	}, [triageRev, triageRead, client]);
	// What became of a run is read from the conversation and the agent, with
	// no new revision of the ref: a turn taken up or ended, a message stored,
	// an agent that came or went. The first status is no change, unless a
	// run was out when the triage was read: it may have ended in between.
	const around =
		status && `${turn}|${statusRev}|${status.connected}|${status.triaging}`;
	const lastAround = useRef<string>(undefined);
	useEffect(() => {
		if (around === undefined || around === lastAround.current) return;
		const first = lastAround.current === undefined;
		lastAround.current = around;
		const { queryKey } = triageQuery;
		const read = client.getQueryData(queryKey);
		// Never read by this page; one on its way may be from before.
		if (!read && client.isFetching({ queryKey, exact: true }) === 0) return;
		if (first && !read?.run) return;
		void client.invalidateQueries({ queryKey, exact: true });
	}, [around, client]);
	// The review's commits and the PR's: whether the analysis is of an older
	// push, and which run is out, go by them, and they move with no write to
	// the triage.
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const commits =
		session &&
		`${snapshotKey(session)} ${session.head?.oid} ${session.head?.mergeBase}`;
	useEffect(() => {
		if (commits === undefined) return;
		const was = triageCommits.get(client);
		if (commits === was) return;
		triageCommits.set(client, commits);
		if (was === undefined) return;
		void client.invalidateQueries({
			queryKey: triageQuery.queryKey,
			exact: true,
		});
	}, [commits, client]);
	// The first head this page hears of may be past the one its triage was
	// read at (a push as it loaded): read again too, once per mismatch, as a
	// server without the push's diff yet answers of the head it has.
	const head = session?.head?.oid;
	const triageOf = useQuery({
		...triageQuery,
		enabled: false,
		select: (view) => view.head,
	}).data;
	const headBehind = useRef("");
	useEffect(() => {
		if (!head || !triageOf) return;
		const pair = head === triageOf ? "" : `${head}|${triageOf}`;
		const again = pair !== "" && pair !== headBehind.current;
		headBehind.current = pair;
		if (!again) return;
		void client.invalidateQueries({
			queryKey: triageQuery.queryKey,
			exact: true,
		});
	}, [head, triageOf, client]);
	// The agent's layout edits (CAR-240: split, merge, reset): the review
	// (its clusters), the engine's answers and the since view's hunks (their
	// pieces cut at the layout) are read again. Absent until the first edit,
	// so its first value is a change too.
	const layoutRev = status?.layoutRev;
	const lastLayout = useRef(layoutRev);
	useEffect(() => {
		if (layoutRev === undefined || layoutRev === lastLayout.current) return;
		lastLayout.current = layoutRev;
		void client.invalidateQueries({ queryKey: REVIEW_KEY });
		// The patch-set list (an edit on an unstarted head starts one), the
		// engine's answers, the since view's hunks.
		layoutMoved(client);
	}, [layoutRev, client]);
}

/**
 * Whether pressing the chip (or Shift+A) opens the review conversation's
 * drawer alone: an agent is connected to this review (`connected`: a
 * spawned agent's process up, even after a failed turn, or a joined
 * session), or on its way (starting, reconnecting, another server
 * answering, a spawn whose runner isn't up yet). A joined session that is
 * away (its watcher lost) opens the setup over it, on Invite: its rejoin
 * view (CAR-495). Otherwise the drawer
 * opens with the agent setup on top of it, so that once the setup is done
 * the conversation is there: an agent that failed with none live
 * (crashed, failed to start), stopped or never joined, configured or not;
 * a spawn with nothing configured; no status.
 */
export function chipOpensDrawer(status: AgentStatus | undefined): boolean {
	if (!status) return false;
	if (status.state === "away") return false;
	if (status.connected) return true;
	if (status.state === "error" || status.error) return false;
	if (status.state === "off") return spawnGap(status) === "starting";
	return (
		status.state === "starting" ||
		status.state === "reconnecting" ||
		status.state === "elsewhere"
	);
}

/**
 * A press (the chip's tap or Shift+A) before the first status read: held
 * until the status lands, then the drawer, with the setup over it when no
 * agent is connected (chipOpensDrawer), never the drawer without the setup
 * it comes with. A second press cancels it, and a failed read spends it:
 * nothing opens later, out of the blue.
 */
let earlyPress = false;

/** The drawer's composer (else the drawer): where focus goes as the setup over it closes. */
const drawerFocusTarget = (): HTMLElement | null => {
	const drawer = document.getElementById("review-conversation");
	return (
		drawer?.querySelector<HTMLElement>('textarea[aria-label="Ask agent"]') ??
		drawer
	);
};

/**
 * Opens the setup over the open drawer: Escape, Close or the backdrop
 * close the setup alone, focus going into the drawer.
 */
export const openSetupOverDrawer = (): void =>
	openAgentSetupOver(drawerFocusTarget);

/** Opens what the status says: the drawer, with the setup over it when no agent is connected. */
export const openForStatus = (status: AgentStatus | undefined): void => {
	openReviewDrawer();
	if (!chipOpensDrawer(status)) {
		// Away: the rejoin view is Invite's.
		if (status?.state === "away") setAgentSetupTab("invite");
		openSetupOverDrawer();
	}
};

/**
 * Presses the chip: an open drawer closes, whatever the agent (it may have
 * left while it was open); else the drawer opens, with the setup over it
 * when no agent is connected; before the first status read, the press is
 * held.
 */
export function pressAgentChip(
	status: AgentStatus | undefined,
	pending: boolean,
): void {
	if (isReviewDrawerOpen()) closeReviewDrawer();
	else if (pending) earlyPress = !earlyPress;
	else openForStatus(status);
}

/** Forgets a held press (tests: the flag outlives a harness without the chip). */
export const resetAgentChipPress = (): void => {
	earlyPress = false;
};

/** The chip's icon colour: the status dot's, as text (agentDot). */
export function agentInk(status: AgentStatus): string {
	switch (agentDot(status)) {
		case "bg-bad":
			return "text-bad";
		case "bg-ok":
			return "text-ok";
		case "bg-warn":
			return "text-warn";
		default:
			return "text-unreviewed";
	}
}

/** The chip's one size, wherever it is (and the space kept for it): its tap target. */
const CHIP_BOX = "flex h-10 w-10 shrink-0 items-center justify-center";

/**
 * The header's right column for the chip, mirroring the logo on the left:
 * always reserved at the chip's size (as of a cutoff, in another
 * reviewer's view and while the chip is docked too, empty then), so the
 * title wraps between the two, the row's height never changes, and the
 * column's top (where the chip docks from) stays put.
 */
export const CHIP_COLUMN =
	"flex h-10 w-10 shrink-0 items-center justify-center";

/**
 * The chip's face, a 32px bordered circle (a control's outline,
 * line-strong), smaller than the logo, so it reads as a button; its icon or
 * spinner (CHIP_ICON px) inside.
 */
const CHIP_FACE =
	"flex h-8 w-8 items-center justify-center rounded-full border border-line-strong bg-raised";

/** Pressed (the drawer open): the agent wash inside agent-edge. */
const CHIP_FACE_PRESSED = CHIP_FACE.replace(
	"border-line-strong bg-raised",
	"border-agent-edge bg-agent",
);
const CHIP_ICON = 18;
/** CHIP_FACE's side (h-8). */
const CHIP_FACE_PX = 32;

/**
 * Whether the header keeps a place for the chip: from the first paint
 * (the overview, which says whether there is an agent, still on its way),
 * until known to have none (as of a cutoff, --viewer, no agent).
 */
export function useAgentChipPlace(asOf: boolean): boolean {
	const overview = useQuery({ ...overviewQuery, enabled: false });
	const on = overview.data?.writes === "on";
	// Reads what the chip read; never asks itself (no chip, no read).
	const status = useQuery({ ...agentStatusQuery, enabled: false });
	if (asOf) return false;
	if (overview.data && !on) return false;
	return !(status.error instanceof ApiError && status.error.status === 404);
}

/**
 * The reviewer's agent and the review conversation in the header, in its
 * own column pinned right (in the sticky row's right end once scrolled):
 * the sparkle alone, coloured by its status, in a bordered circle; the
 * name and detail in the tooltip. One size in every state (CHIP_BOX).
 * The number of the conversation's unseen answers sits on the lower right
 * while there are any (a joined session's plug inside it, before the
 * number; the plug alone otherwise), and it looks pressed while the drawer
 * is open. Pressing it toggles the drawer, opening the agent setup over
 * it when no agent is connected (chipOpensDrawer); a press before the
 * first status read waits for it (pressAgentChip). Until the overview says whether there is an agent, and
 * on its first read, a spinner in the icon's place; no number until the
 * threads are read (never a 0). None where the review has no agent
 * (--viewer, --as-of).
 */
export function AgentChip({
	dismissKey,
	asOf = false,
}: {
	/** Closes the tooltip whenever it changes (the chip moved). */
	dismissKey?: unknown;
	/** As of a cutoff (the session says): no agent, no chip. */
	asOf?: boolean;
} = {}) {
	const client = useQueryClient();
	const on = useAgentOn();
	const status = useQuery({ ...agentStatusQuery, enabled: on });
	const place = useAgentChipPlace(asOf);
	useAgentSync(client, status.data);
	const conversation = useReviewConversation();
	const drawerOpen = useReviewDrawerOpen();
	// A press held before the first status read: acted on once it lands.
	const statusData = status.data;
	useEffect(() => {
		if (!earlyPress || !statusData) return;
		earlyPress = false;
		// Replayed as an open, never a toggle.
		openForStatus(statusData);
	}, [statusData]);
	// A failed read spends it, as leaving the review does.
	useEffect(() => {
		if (status.isError) earlyPress = false;
	}, [status.isError]);
	useEffect(
		() => () => {
			earlyPress = false;
		},
		[],
	);
	if (!place) return null;
	if (!on) {
		// Whether there is an agent isn't known yet: its place, spinning.
		return (
			<span
				aria-hidden
				data-chip-space
				data-testid="agent-chip-pending"
				className={CHIP_BOX}
			>
				<span className={CHIP_FACE}>
					<SpinnerIcon size={CHIP_ICON} />
				</span>
			</span>
		);
	}
	const data = status.data;
	const tip = data
		? agentTip(data)
		: status.error
			? status.error.message
			: "Loading your agent";
	const joined = data?.via === "mcp" && Boolean(data.joined);
	const thread = conversation.thread;
	// The agent's answers not yet seen; only once the threads are read
	// (never a 0 while they load), and only while unseen.
	const count = thread?.unread ? unseenMessages(thread).length : 0;
	// The chip opens and closes the drawer, whatever the agent; until the
	// first status read, neither (a press is held, above).
	const drawer = drawerOpen || !status.isPending;
	const pressed = drawerOpen;
	// Both jobs (the conversation, the agent), then the status.
	const name = [
		"Review conversation",
		`Your agent: ${tip}`,
		count > 0 ? `${count} unread` : "",
	]
		.filter(Boolean)
		.join(" · ");
	const plug = (
		<span aria-hidden data-testid="agent-chip-plug" className="flex">
			<PlugIcon size={10} />
		</span>
	);
	return (
		<Tooltip content={tip} describe={false} dismissKey={dismissKey}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					data-testid="agent-chip"
					data-state={data?.state}
					data-via={data?.via}
					aria-label={name}
					aria-busy={status.isPending || undefined}
					aria-expanded={drawer ? pressed : undefined}
					aria-controls={drawer ? "review-conversation" : undefined}
					onClick={() => pressAgentChip(data, status.isPending)}
					className={`group ${CHIP_BOX} rounded-full focus-visible:outline-2 focus-visible:outline-accent`}
				>
					<span
						data-testid="agent-chip-face"
						className={`relative ${
							pressed
								? CHIP_FACE_PRESSED
								: `${
										joined
											? CHIP_FACE.replace(
													"border-line-strong",
													"border-agent-edge",
												)
											: CHIP_FACE
									} group-hover:bg-overlay`
						}`}
					>
						{status.isPending ? (
							<span data-testid="agent-chip-loading" className="flex">
								<SpinnerIcon size={CHIP_ICON} />
							</span>
						) : (
							<span
								data-testid="agent-chip-icon"
								className={`flex ${data ? agentInk(data) : "text-bad"}`}
							>
								<SparkleFillIcon size={CHIP_ICON} aria-hidden />
							</span>
						)}
						{/* Decoration on the top-right; the badges below paint over it. */}
						<AgentChipHalo size={CHIP_FACE_PX} />
						{count > 0 ? (
							<span
								aria-hidden
								data-testid="agent-chip-count"
								// 4px past the face: the docked chip's face is 4px from a
								// phone's edge (App's row slot), so the badge ends on it.
								className="absolute -right-1 -bottom-1.5 flex h-4 min-w-4 items-center justify-center gap-0.5 rounded-full border border-agent-edge bg-agent px-1 text-[11px] leading-none font-bold text-agent-ink tabular-nums"
							>
								{joined && plug}
								{count}
							</span>
						) : (
							joined && (
								<span
									aria-hidden
									className="absolute -right-1 -bottom-1 flex rounded-full border border-agent-edge bg-agent p-px text-agent-ink"
								>
									{plug}
								</span>
							)
						)}
					</span>
				</button>
			)}
		</Tooltip>
	);
}
