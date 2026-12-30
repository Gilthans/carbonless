import {
	AlertIcon,
	PulseIcon,
	SparkleFillIcon,
	SquareFillIcon,
	XIcon,
} from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type KeyboardEvent,
	type MouseEvent,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { type AgentThread, MAX_AGENT_TEXT } from "../../shared/agent";
import { CHAPTERS_ASKS, SPLIT_ASK } from "../../shared/quickQuestions";
import { sessionQuery } from "../api";
import {
	DRAWER_WIDTH,
	type DrawerMode,
	DrawerShell,
	useDrawerMode,
} from "../DrawerShell";
import { Spinner } from "../Spinner";
import { useShortcut } from "../shortcuts";
import { Tooltip } from "../Tooltip";
import { newClientId } from "../threads/newThreads";
import { NOT_PHONE, useMedia } from "../useMedia";
import { pressAgentChip } from "./AgentChip";
import { AgentMessageItems, agentName, useAnswering } from "./AgentThreadCard";
import { askReview, replyAgent, useAgentWrites } from "./agentWrites";
import { agentStatusQuery, postAgentCancel, useAgentOn } from "./api";
import {
	chaptersAskPage,
	chaptersAskPageSplit,
	dropChaptersAsk,
	markChaptersAsk,
	takeChaptersAsk,
} from "./chaptersAsk";
import {
	closeReviewDrawer,
	isReviewDrawerOpen,
	takeComposerCaret,
	useComposerCaretRequests,
	useReviewDrawerOpen,
} from "./drawerStore";
import { END_PIN, useEndPin } from "./endPin";
import { OneTapQuestions } from "./QuickQuestionChips";
import {
	reviewQuestionList,
	viewedPatchset,
	withQuestion,
} from "./quickQuestions";
import { useReviewConversation } from "./reviewConversation";
import { SkillHint, useSkillPicker } from "./SkillPicker";
import {
	isAgentSetupOpen,
	openAgentSetup,
	useAgentSetupOpen,
} from "./setupStore";
import {
	unseenMessages,
	useAgentDraft,
	useAgentThreadsFailed,
	useDrawerSendView,
	useSeenWriter,
} from "./threadAgent";

export { DRAWER_WIDTH };

/** The draft store's key for the review conversation's composer (no GitHub thread id looks like it). */
export const DRAFT_KEY = ":review";
/** The shortcut that toggles the drawer. */
const DRAWER_KEYS = "Shift+a";

/** Stands in for a conversation not opened yet (useAnswering wants one). */
const NONE: AgentThread = {
	id: "",
	anchor: { subject: "review" },
	openedBy: "human",
	at: "",
	messages: [],
	resolved: false,
	waiting: false,
	unread: false,
};

/** Links in an answer that lead to the code or another conversation: a phone's drawer gives way to them. */
const LEADS_AWAY =
	'a[data-testid="agent-code-link"], a[data-testid="agent-conversation-link"], [data-testid="agent-re-go"]:not([aria-disabled]), [data-testid="agent-started-item"]';

const ICON_BUTTON =
	"flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";

/**
 * Whether the drawer takes its width from the page (open, on a wide
 * desktop): App narrows the page, header included, by DRAWER_WIDTH.
 */
export function useDrawerPush(): boolean {
	return useReviewDrawerMode() === "push";
}

function useReviewDrawerMode(): DrawerMode | null {
	const open = useReviewDrawerOpen();
	const on = useAgentOn();
	return useDrawerMode(open && on);
}

const focusChip = () =>
	document.querySelector<HTMLElement>('[data-testid="agent-chip"]')?.focus();

/**
 * The review conversation (the one agent conversation about the whole
 * review), from the header chip: docked on the right at full height on a
 * desktop (pushing the page on a wide one, over it below DRAWER_PUSH),
 * full screen on a phone. Its header: the sparkle, "Whole review", the
 * message count, the agent status (the Your agent modal) and Close. Its
 * body: the messages as the thread conversations show them, the "new"
 * rule above unread answers (opened there, else at the end), the turn
 * under way with Stop. Then the composer, which sends the comparison
 * Files changed shows. While the agent threads are read, a spinner; a
 * failed read, an error with Retry; an empty conversation, the composer
 * alone, focused. Escape, Close or the chip close it, focus back on the
 * chip. It opens only on the reviewer's tap or key; with no agent
 * connected, the agent setup opens over it (a native modal dialog, in the
 * top layer: above the docked drawer and a phone's full-screen one), and
 * Escape closes the setup first, focus going into the drawer, then the
 * drawer. Its status button opens the setup over it too, focus back on the button.
 */
export function ReviewConversationDrawer() {
	const open = useReviewDrawerOpen();
	const on = useAgentOn();
	const status = useQuery({ ...agentStatusQuery, enabled: false });
	useShortcut({
		keys: DRAWER_KEYS,
		label: "Whole review conversation",
		group: "Global",
		when: () => on,
		run: (e) => {
			e.preventDefault();
			if (!isReviewDrawerOpen()) {
				// The chip's press: the drawer (the setup over it with no agent
				// connected), or held for the first status read.
				pressAgentChip(status.data, status.isPending);
				return;
			}
			// Closed from inside: focus goes back to the chip, as Close does.
			const inside = document
				.getElementById("review-conversation")
				?.contains(document.activeElement);
			closeReviewDrawer();
			if (inside) focusChip();
		},
	});
	// Never outlives its review: leaving it (App unmounts) or another
	// review (App keys this by the review) closes it, so coming back never
	// opens it, or takes focus, by itself.
	// A chapters ask's mark (CAR-539) belongs to its review: gone with it.
	useEffect(
		() => () => {
			closeReviewDrawer();
			dropChaptersAsk();
		},
		[],
	);
	if (!open || !on) return null;
	return <Drawer />;
}

function Drawer() {
	const client = useQueryClient();
	const phone = !useMedia(NOT_PHONE);
	const panel = useRef<HTMLElement>(null);
	const status = useQuery({ ...agentStatusQuery, enabled: false }).data;
	const viewer =
		useQuery({ ...sessionQuery, enabled: false }).data?.viewer ?? "you";
	const { thread, loading, failed } = useReviewConversation();
	const { retry } = useAgentThreadsFailed();
	const turn = useAnswering(thread ?? NONE, status);
	const answering = thread ? turn : undefined;
	const writes = useAgentWrites();
	const pending = [...writes.pending.entries()].filter(
		([, w]) =>
			(w.review === true && w.thread === undefined) ||
			(thread !== undefined && w.thread === thread.id),
	);
	const stop = useMutation({
		mutationFn: postAgentCancel,
		onSettled: () =>
			client.invalidateQueries({ queryKey: agentStatusQuery.queryKey }),
	});
	const scroller = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	// Opened at the newest message, kept there while the reader is; scrolled
	// up, nothing in sight moves as an answer lands (CAR-316).
	const pin = useEndPin(scroller, content);
	const box = useRef<HTMLTextAreaElement>(null);
	// Under the setup's modal the answers aren't read: none is marked seen.
	const setupOpen = useAgentSetupOpen();
	useSeenWriter(thread, !setupOpen, scroller);
	// The first answer unseen as it opened: the rule stays there.
	const [divider, setDivider] = useState<string | undefined>(undefined);
	const firstUnseen = thread?.unread
		? unseenMessages(thread)[0]?.id
		: undefined;
	useEffect(() => {
		if (firstUnseen) setDivider((d) => d ?? firstUnseen);
	}, [firstUnseen]);
	// Opened at the rule, once it shows (else at the end: useEndPin).
	const scrolledTo = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		if (!divider || scrolledTo.current === divider) return;
		const rule = scroller.current?.querySelector<HTMLElement>(
			'[data-testid="agent-new-divider"]',
		);
		if (!rule) return;
		scrolledTo.current = divider;
		// The reader's place, not the end: the pin lets go (CAR-410).
		pin.leave();
		rule.scrollIntoView?.({ block: "start" });
	});
	const empty = !loading && !failed && (thread?.messages.length ?? 0) === 0;
	// Focus comes in on open: the composer of an empty conversation, else
	// the drawer itself (no keyboard popping up over the answers).
	const focused = useRef<"panel" | "composer" | null>(null);
	useEffect(() => {
		// The setup over it has focus; closed, it sends focus to the
		// composer (openSetupOverDrawer), which counts as the open's focus.
		if (isAgentSetupOpen()) {
			focused.current ??= "composer";
			return;
		}
		// An ask button's text put the caret in the composer: it keeps it.
		if (focused.current === null && document.activeElement === box.current) {
			focused.current = "composer";
			return;
		}
		if (empty && pending.length === 0 && focused.current !== "composer") {
			focused.current = "composer";
			box.current?.focus({ preventScroll: true });
		} else if (focused.current === null) {
			focused.current = "panel";
			panel.current?.focus({ preventScroll: true });
		}
	}, [empty, pending.length]);
	const close = () => {
		closeReviewDrawer();
		focusChip();
	};
	// A phone's full-screen drawer gives way to the code or conversation a link leads to.
	const onClick = (e: MouseEvent<HTMLElement>) => {
		if (!phone) return;
		if ((e.target as Element | null)?.closest?.(LEADS_AWAY)) {
			closeReviewDrawer();
		}
	};
	const count = thread?.messages.length ?? 0;
	return (
		<DrawerShell
			id="review-conversation"
			label="Whole review conversation"
			panel={panel}
			edge="border-agent-edge"
			onClose={close}
		>
			<div className="flex h-14 shrink-0 items-center gap-2 border-b border-line bg-band pr-2 pl-4">
				<SparkleFillIcon
					size={18}
					aria-hidden
					className="shrink-0 text-agent-ink"
				/>
				<h2 className="font-semibold text-ink">Whole review</h2>
				{count > 0 && (
					<span
						data-testid="review-conversation-count"
						className="text-sm text-agent-ink tabular-nums"
					>
						{count}
						<span className="sr-only">
							{count === 1 ? " message" : " messages"}
						</span>
					</span>
				)}
				<Tooltip content="Agent status" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Agent status"
							data-testid="review-conversation-status"
							// Over the drawer, which stays open behind it (a phone's
							// full-screen one too): closed, the conversation is there.
							onClick={openAgentSetup}
							className={`ml-auto ${ICON_BUTTON}`}
						>
							<PulseIcon size={18} aria-hidden />
						</button>
					)}
				</Tooltip>
				<Tooltip content="Close" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Close"
							onClick={close}
							className={ICON_BUTTON}
						>
							<XIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
			{/* Opened at the end, kept there while the reader is (useEndPin). */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a delegated listener for the links inside. */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the links handle their own keys. */}
			<div
				ref={scroller}
				data-testid="review-conversation-scroll"
				onClick={onClick}
				onScroll={pin.onScroll}
				className={`flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 py-3 ${END_PIN}`}
			>
				{/* Short, it sits at the bottom, by the composer. */}
				<div ref={content} className="flex flex-1 flex-col justify-end">
					{loading ? (
						<div
							data-testid="review-conversation-loading"
							aria-busy="true"
							className="flex flex-1 items-center justify-center"
						>
							<Spinner label="Loading the conversation" size={24} />
						</div>
					) : failed ? (
						<p
							role="alert"
							className="flex flex-wrap items-center gap-2 text-sm text-bad"
						>
							<AlertIcon size={14} aria-hidden />
							Couldn't read the conversation
							<button
								type="button"
								onClick={retry}
								className="flex h-10 items-center rounded-md px-3 font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
							>
								Retry
							</button>
						</p>
					) : (
						<div className="space-y-3">
							<AgentMessageItems
								thread={thread}
								status={status}
								answering={answering}
								viewer={viewer}
								name={agentName(thread ?? NONE, status)}
								pending={pending}
								divider={divider}
								stop={
									<button
										type="button"
										data-testid="agent-stop"
										disabled={stop.isPending}
										onClick={() => stop.mutate()}
										className="ml-auto flex h-10 items-center gap-1.5 rounded-md border border-line-strong px-3 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint"
									>
										<SquareFillIcon size={12} aria-hidden />
										Stop
									</button>
								}
							/>
						</div>
					)}
				</div>
			</div>
			{!loading && !failed && <Composer thread={thread} box={box} />}
		</DrawerShell>
	);
}

const bytes = (t: string) => new TextEncoder().encode(t).length;

/**
 * "Ask agent…": Ctrl/Cmd+Enter or the sparkle sends. Its text is a draft
 * (kept while the drawer closes); sent, the box empties at once and the
 * message shows on its way (refused: why, Retry, Discard), never back in
 * the box, so a resend can't send it twice.
 */
function Composer(props: {
	thread: AgentThread | undefined;
	box: React.RefObject<HTMLTextAreaElement | null>;
}) {
	const client = useQueryClient();
	const [text, setText] = useAgentDraft(DRAFT_KEY);
	const view = useDrawerSendView();
	const { box } = props;
	const tooLong = bytes(text) > MAX_AGENT_TEXT;
	const blank = !text.trim();
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured as the text changes.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + 2}px`;
	}, [text]);
	// The one-tap questions: PS2 or later looked at, the re-review's.
	const patchsets = useQuery({ ...sessionQuery, enabled: false }).data
		?.patchsets.length;
	const list = reviewQuestionList(viewedPatchset(view.target, patchsets));
	const caretToEnd = useRef(false);
	// An ask button's text (CAR-539) asks for the caret from outside.
	const caretRequests = useComposerCaretRequests();
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once the tapped question is in the box.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		const asked = takeComposerCaret();
		if (!caretToEnd.current && !asked) return;
		caretToEnd.current = false;
		el.focus({ preventScroll: true });
		el.setSelectionRange(el.value.length, el.value.length);
	}, [text, caretRequests]);
	const pick = (tapped: string) => {
		caretToEnd.current = true;
		// A tapped chapters ask is its button's (CAR-540): on a page that
		// makes asks, its send starts that page's head's patch set, and
		// once the review has a split the split ask is that page's "Split
		// again" (it says what it replaces) rather than a bare split.
		const page = chaptersAskPage();
		let question = tapped;
		if (page && CHAPTERS_ASKS.includes(tapped)) {
			if (tapped === SPLIT_ASK) question = chaptersAskPageSplit() ?? tapped;
			markChaptersAsk(question, page);
		}
		setText(withQuestion(text, question));
	};
	const send = () => {
		if (blank || tooLong) return;
		// A chapters button's ask still in the text (CAR-539): crb starts
		// the page's head's patch set before the agent is handed it; only
		// when sent from the page it was made on.
		const ask = takeChaptersAsk(text, chaptersAskPage());
		if (props.thread) {
			replyAgent(client, props.thread.id, text, newClientId(), view, ask);
		} else {
			// Its state shows from the write itself (useAgentWrites), not
			// from this promise: a refusal stays on the item until Retry.
			void askReview(client, text, newClientId(), view, ask);
		}
		setText("");
	};
	const skills = useSkillPicker({ text, setText, box });
	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (skills.onKeyDown(e)) return;
		if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			send();
		}
	};
	return (
		<div className="shrink-0 space-y-2 border-t border-line px-4 pt-3 pb-4">
			<OneTapQuestions list={list} onPick={pick} />
			<div className="flex items-end gap-2">
				<div className="relative min-w-0 flex-1">
					<textarea
						ref={box}
						aria-label="Ask agent"
						placeholder="Ask agent…"
						rows={2}
						value={text}
						onChange={(e) => setText(e.target.value)}
						onKeyDown={onKeyDown}
						{...skills.boxProps}
						className="block max-h-60 min-h-16 w-full min-w-0 resize-none rounded-md border border-agent-edge bg-raised px-3 py-2 text-sm leading-normal text-ink placeholder:text-faint focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent"
					/>
					<SkillHint
						text={text}
						hint={skills.placeholder}
						className="rounded-md px-3 py-2 text-sm leading-normal"
					/>
					{skills.picker}
				</div>
				<Tooltip content="Send to agent" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Send to agent"
							disabled={blank || tooLong}
							onClick={send}
							onMouseDown={(e) => e.preventDefault()}
							className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-agent-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint disabled:hover:bg-transparent"
						>
							<SparkleFillIcon size={18} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
		</div>
	);
}
