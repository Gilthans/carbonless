import { PaperAirplaneIcon, SparkleFillIcon } from "@primer/octicons-react";
import { useQueryClient } from "@tanstack/react-query";
import {
	type KeyboardEvent,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { MAX_AGENT_TEXT } from "../../shared/agent";
import { isPendingThread, type ReviewThread } from "../../shared/types";
import { askAgentOnThread, replyAgent } from "../agent/agentWrites";
import {
	agentDraftText,
	setAgentDraft,
	useAgentDraft,
	useAgentThreadsRead,
	useSendView,
	useThreadAgentContext,
} from "../agent/threadAgent";
import {
	CommentPreview,
	PREVIEW_KEYS,
	PreviewToggle,
	useWritePreview,
} from "../CommentPreview";
import { petalBurst } from "../flair/petalBurst";
import { SpinnerIcon } from "../Spinner";
import type { Shortcut } from "../shortcuts";
import { Tooltip } from "../Tooltip";
import { useClearOfNotices } from "./clearOfNotices";
import { useDraft } from "./drafts";
import { newClientId } from "./newThreads";
import { useThreadWriter, useThreadWrites } from "./threadWrites";

/** The reply and edit boxes' own keys (their textareas handle them), for the help. */
export const EDITOR_KEYS: Omit<Shortcut, "run" | "when">[] = [
	{
		keys: "Mod+Enter",
		label: "Send the reply, save the edit",
		group: "Threads",
	},
	{
		keys: "Escape",
		label: "Leave the reply, cancel the edit",
		group: "Threads",
	},
	{
		keys: PREVIEW_KEYS,
		label: "Write or preview a comment",
		group: "Threads",
	},
];

/**
 * A thread's reply box: plain text, one line until focused, growing with
 * what's typed. Send (or Ctrl/Cmd+Enter) posts it to GitHub at once; blank
 * text can't be sent; Escape leaves the box, keeping the draft. What's
 * typed is the thread's draft (drafts.ts): it outlives closing the thread.
 */
export function ReplyBox(props: {
	thread: ReviewThread;
	/** Told when the box opens (focused, or holding a draft) and closes. */
	onOpenChange?: (open: boolean) => void;
}) {
	const { thread } = props;
	const writer = useThreadWriter();
	const client = useQueryClient();
	// The thread's agent conversation open: the box asks the agent, with
	// its own text (kept while it closes), and "Ask agent…" fades in.
	const agent = useThreadAgentContext();
	const asking = agent?.open === true;
	const conversation = agent?.conversation;
	const view = useSendView();
	const [reply, setReply] = useDraft(thread.id);
	const [question, setQuestion] = useAgentDraft(thread.id);
	const text = asking ? question : reply;
	const setText = asking ? setQuestion : setReply;
	// GitHub couldn't be read: whether the thread is open is unknown.
	const off = asking && conversation?.githubUnknown === true;
	// The agent threads not read yet, or their read failed: a conversation
	// may exist unseen, so nothing is sent (the box still takes a draft).
	const read = useAgentThreadsRead();
	const unread = asking && !conversation && read.state !== "in";
	const [focused, setFocused] = useState(false);
	const box = useRef<HTMLTextAreaElement>(null);
	const row = useRef<HTMLDivElement>(null);
	const sendButton = useRef<HTMLButtonElement | null>(null);
	// A refused reply is back in the box: keep it above the notice.
	const refused =
		useThreadWrites()
			.threads.get(thread.id)
			?.refused.some((f) => f.action === "Reply" && !f.retrying) ?? false;
	useClearOfNotices(row, refused);
	const tooLong = asking && bytes(text) > MAX_AGENT_TEXT;
	const blank = !text.trim();
	const open = focused || !blank;
	// Ask agent never posts to GitHub: no preview there (CAR-202).
	const write = useWritePreview({ initial: "write", text, box, off: asking });
	const previewing = write.mode === "preview";
	const { onOpenChange } = props;
	useEffect(() => onOpenChange?.(open), [open, onOpenChange]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured as the text changes.
	useLayoutEffect(() => {
		const el = box.current;
		// Previewing, the hidden box keeps its height (re-measured on Write).
		if (!el || previewing) return;
		el.style.height = "auto";
		if (open) el.style.height = `${el.scrollHeight + 2}px`;
	}, [text, open, previewing]);
	const composer = agent?.composerRef;
	useEffect(() => {
		if (!composer) return;
		composer.current = box.current;
		return () => {
			composer.current = null;
		};
	}, [composer]);
	// Just posted, GitHub's id for it on its way (CAR-603): what's typed
	// waits (it moves to the thread's id), Send shows a spinner.
	const waiting = isPendingThread(thread.id);
	const send = () => {
		if (waiting) return;
		if (asking) {
			const now = agentDraftText(thread.id);
			if (!now.trim() || off || unread || bytes(now) > MAX_AGENT_TEXT) return;
			if (conversation) {
				replyAgent(client, conversation.id, now, newClientId(), view);
			} else {
				askAgentOnThread(client, thread.id, now, newClientId(), view);
			}
			setAgentDraft(thread.id, "");
			return;
		}
		// What the store holds now, not this render's copy: one send per text.
		const now = writer.drafts.text(thread.id);
		if (!now.trim()) return;
		writer.reply(thread.id, now);
		// From the send button, on the press (Ctrl+Enter too), not on GitHub's answer.
		petalBurst(sendButton.current, "reply");
	};
	const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
		write.onKeyDown(e);
		if (e.defaultPrevented) return;
		if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			// Sent by keys from Preview: the cleared box takes the focus back,
			// as when sent from Write, for the next reply.
			if (previewing) write.focusOnWrite();
			send();
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.currentTarget.blur();
		}
	};
	const sendLabel = asking ? "Send to agent" : "Reply";
	return (
		<div ref={row} data-testid="reply-box" className="flex items-end gap-1.5">
			<div className="relative min-w-0 flex-1">
				<textarea
					ref={box}
					hidden={previewing}
					aria-label={asking ? "Ask agent" : "Reply"}
					placeholder={asking ? "Ask agent…" : "Reply…"}
					rows={open ? 3 : 1}
					value={text}
					disabled={off}
					onChange={(e) => setText(e.target.value)}
					onFocus={() => setFocused(true)}
					onBlur={() => setFocused(false)}
					onKeyDown={onKeyDown}
					// Open, it's at least as tall as the toggle above Send (40 + 4 + 40),
					// asking the agent too, so switching never changes its height.
					className={`block max-h-80 w-full ${open ? "min-h-[84px]" : "min-h-10"} min-w-0 resize-none rounded-md border bg-raised px-3 py-2 text-sm leading-normal text-ink placeholder:text-transparent focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60 ${
						asking ? "border-agent-edge" : "border-line-strong"
					}`}
				/>
				{previewing && (
					<CommentPreview
						text={text}
						{...write.previewProps}
						onKeyDown={onKeyDown}
						className="max-h-80 min-h-[84px]"
					/>
				)}
				{/* The placeholders, crossfading as the box changes hands. */}
				{!text && (
					<span
						aria-hidden
						// Clipped inside the box: closed on a phone beside Resolve and
						// the agent's handle it can be narrower than its hint.
						className="pointer-events-none absolute top-2 right-3 left-3 overflow-hidden text-sm leading-normal text-ellipsis whitespace-nowrap text-faint"
					>
						<span
							className={`transition-opacity duration-200 motion-reduce:transition-none ${asking ? "opacity-0" : "opacity-100"}`}
						>
							Reply…
						</span>
						<span
							className={`absolute top-0 left-0 whitespace-nowrap transition-opacity duration-200 motion-reduce:transition-none ${asking ? "opacity-100" : "opacity-0"}`}
						>
							Ask agent…
						</span>
					</span>
				)}
			</div>
			{/* Open: the toggle level with the box's top, Send with its bottom. */}
			<div
				data-testid="reply-side"
				className="flex shrink-0 flex-col items-end justify-end gap-1 self-stretch"
			>
				{/* Open, its slot is kept (unseen while empty or asking the agent):
				    typing or switching to Ask agent never changes the box's width. */}
				{open && (
					<PreviewToggle
						{...write.toggleProps}
						unseen={asking || !write.toggle}
						className="mb-auto"
					/>
				)}
				<Tooltip content={sendLabel} describe={false}>
					{(trigger) => (
						<button
							{...trigger}
							ref={(el) => {
								trigger.ref(el);
								sendButton.current = el;
							}}
							type="button"
							aria-label={sendLabel}
							aria-busy={waiting || undefined}
							disabled={waiting || blank || off || unread || tooLong}
							onClick={send}
							// Keeps the box's focus (and so its size) on a mouse click.
							onMouseDown={(e) => e.preventDefault()}
							className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-md hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint disabled:hover:bg-transparent ${
								asking ? "text-agent-ink" : "text-link"
							}`}
						>
							{waiting ? (
								<SpinnerIcon size={16} />
							) : asking ? (
								<SparkleFillIcon size={16} aria-hidden />
							) : (
								<PaperAirplaneIcon size={16} aria-hidden />
							)}
						</button>
					)}
				</Tooltip>
			</div>
		</div>
	);
}

const bytes = (t: string) => new TextEncoder().encode(t).length;
