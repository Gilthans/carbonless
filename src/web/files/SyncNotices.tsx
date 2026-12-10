import {
	AlertIcon,
	ClockIcon,
	SyncIcon,
	TrashIcon,
	type XIcon,
} from "@primer/octicons-react";
import { useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	useLayoutEffect,
	useRef,
	useSyncExternalStore,
} from "react";
import { artifactsSyncFor } from "../artifacts/artifactsSync";
import { LabeledIcon } from "../overview/parts";
import { Tooltip } from "../Tooltip";
import {
	type ThreadWriteView,
	useThreadWriter,
	useThreadWrites,
} from "../threads/threadWrites";
import { RefusedWrites, writeWhere } from "./RefusedWrites";
import { describePending, pendingFiles, type SyncState } from "./stateSync";
import { useSetStates, useSyncState } from "./useSetStates";

const changes = (n: number) => `${n} ${n === 1 ? "change" : "changes"}`;

/**
 * Where the save notices stack, fixed at the bottom of the window: above
 * the floating Files button while there is one (narrow), bottom right from
 * md up. Home's view save uses the same place.
 */
export const NOTICE_STACK =
	"pointer-events-none fixed inset-x-3 bottom-20 z-40 flex flex-col gap-2 sm:inset-x-auto sm:left-4 sm:w-96 sm:max-w-[calc(100vw-2rem-var(--drawer-push,0px))] md:right-[calc(1rem+var(--drawer-push,0px))] md:bottom-4 md:left-auto md:w-80";

/** Yellow: a save that has waited over DELAYED_MS, why, and what it saves. */
export function DelayedNotice(props: {
	what: string;
	/** Why it waits (the last transient failure), if it failed meanwhile. */
	waiting?: string | null;
	detail?: string;
	testId?: string;
}) {
	return (
		<div
			data-testid={props.testId ?? "save-delayed"}
			className="pointer-events-auto overflow-hidden rounded-lg border border-warn/50 bg-raised shadow-float"
		>
			<div className="flex min-h-10 items-center gap-2 bg-warn/10 px-3 py-2 text-sm">
				<LabeledIcon
					icon={ClockIcon}
					label="Saving is delayed"
					className="text-warn"
				/>
				<p className="min-w-0 flex-1 break-words text-ink">
					{props.what}
					{props.waiting && (
						<span
							data-testid="save-waiting"
							className="block text-xs break-words text-muted"
						>
							{props.waiting}
						</span>
					)}
					{props.detail && (
						<span className="block font-mono text-xs break-words text-muted">
							{props.detail}
						</span>
					)}
				</p>
			</div>
		</div>
	);
}

/** Red: a save refused (or stalled), what it was, the error, and its buttons. */
export function FailedNotice(props: {
	testId: string;
	label: string;
	what: string;
	detail?: string;
	error: string;
	actions: ReactNode;
}) {
	return (
		<div
			role="alert"
			data-testid={props.testId}
			className="pointer-events-auto overflow-hidden rounded-lg border border-bad/50 bg-raised shadow-float"
		>
			<div className="flex items-start gap-2 bg-bad/10 py-1 pr-1 pl-3">
				<LabeledIcon
					icon={AlertIcon}
					label={props.label}
					className="mt-2.5 text-bad"
				/>
				<div className="min-w-0 flex-1 py-2 text-sm">
					<p className="break-words font-medium text-ink">{props.what}</p>
					{props.detail && (
						<p className="font-mono text-xs break-words text-muted">
							{props.detail}
						</p>
					)}
					<p className="break-words text-bad">{props.error}</p>
				</div>
				{props.actions}
			</div>
		</div>
	);
}

/**
 * Unsaved review state, fixed at the bottom of the window: above the
 * floating Files button while there is one (narrow), bottom right once the
 * file tree is a sidebar on the left (md+), so neither is covered.
 * - Yellow: "Saving N changes…" once a change being synced has waited over
 *   5 s (retries included), why it waits, and the files; gone by itself once
 *   all are stored.
 * - Red: changes the server refused, the error and Retry. The other changes
 *   keep syncing. Also red once 5 transient failures in a row kept changes
 *   waiting (the last error and Retry), while retrying goes on.
 * The changes stay on screen either way. Thread writes (replies, resolve,
 * unresolve, edits, deletes) on their way show the same way, one notice per
 * thread, naming the thread and the action (ThreadWriteNotices); those
 * GitHub refused are listed under one chip at the bottom (RefusedWrites).
 */
export function SyncNotices() {
	const files = useSyncState();
	const { retry } = useSetStates();
	// Review artifacts' marks (CAR-438): their own sync, the same notices.
	const artifactSync = artifactsSyncFor(useQueryClient());
	const artifacts = useSyncExternalStore(
		artifactSync.subscribe,
		artifactSync.getState,
		artifactSync.getState,
	);
	const writes = useThreadWrites();
	const stack = useRef<HTMLDivElement>(null);
	const writeNotices = [...writes.threads.values()].filter(
		(t) => t.stalled || t.delayed || t.resumed,
	);
	const shown =
		files.pending.size > 0 ||
		artifacts.pending.size > 0 ||
		writeNotices.length > 0 ||
		writes.refused.length > 0;
	// How far up from the window's bottom the notices reach, as
	// --sync-notices, so the file list can pad its end by it.
	useLayoutEffect(() => {
		const root = document.documentElement;
		const el = stack.current;
		if (!shown || !el) {
			root.style.removeProperty("--sync-notices");
			return;
		}
		const measure = () => {
			const r = el.getBoundingClientRect();
			if (r.height === 0) root.style.removeProperty("--sync-notices");
			else {
				const reach = window.innerHeight - r.top + 8;
				root.style.setProperty("--sync-notices", `${Math.ceil(reach)}px`);
			}
		};
		measure();
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		observer?.observe(el);
		window.addEventListener("resize", measure);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", measure);
			root.style.removeProperty("--sync-notices");
		};
	}, [shown]);
	// Nothing unsaved: nothing here. With something unsaved the status region
	// is in place (empty) before the delayed notice fills it, so it's announced.
	if (!shown) return null;
	return (
		<div ref={stack} data-testid="sync-notices" className={NOTICE_STACK}>
			<ThreadWriteNotices threads={writeNotices} />
			<MarkNotices state={files} retry={retry} />
			<MarkNotices state={artifacts} retry={() => artifactSync.retry()} />
			<RefusedWrites />
		</div>
	);
}

/** One sync's marks not yet stored: refused, stalled, or delayed. */
function MarkNotices(props: { state: SyncState; retry: () => void }) {
	const { pending, rejected, delayed, failure, waiting, stalled } = props.state;
	const { retry } = props;
	if (pending.size === 0) return null;
	const syncing = new Map([...pending].filter(([key]) => !rejected.has(key)));
	const showStalled = stalled !== null && syncing.size > 0;
	const showDelayed = delayed && syncing.size > 0 && !showStalled;
	const retryButton = (
		<Tooltip content="Retry" describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label="Retry saving"
					onClick={retry}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					<SyncIcon aria-hidden />
				</button>
			)}
		</Tooltip>
	);
	return (
		<>
			{failure && rejected.size > 0 && (
				<FailedNotice
					testId="save-failed"
					label="Not saved"
					what={describePending(rejected)}
					detail={rejected.size > 1 ? pendingFiles(rejected) : undefined}
					error={failure.message}
					actions={retryButton}
				/>
			)}
			{showStalled && (
				// Transient failures that kept on: red, though retrying goes on.
				<FailedNotice
					testId="save-stalled"
					label="Not saved yet, still retrying"
					what={describePending(syncing)}
					detail={syncing.size > 1 ? pendingFiles(syncing) : undefined}
					error={stalled.message}
					actions={retryButton}
				/>
			)}
			<div role="status">
				{showDelayed && (
					<DelayedNotice
						what={`Saving ${changes(syncing.size)}…`}
						waiting={waiting}
						detail={pendingFiles(syncing)}
					/>
				)}
			</div>
		</>
	);
}

const NOTICE_RED =
	"pointer-events-auto overflow-hidden rounded-lg border border-bad/50 bg-raised shadow-float";

/**
 * Thread writes not yet on GitHub, one notice per thread: red with Retry
 * when refused (a pending review: its link) or after STALL_ATTEMPTS
 * transient failures, yellow once one has waited over 5 s.
 */
function ThreadWriteNotices({ threads }: { threads: ThreadWriteView[] }) {
	const client = useQueryClient();
	const writer = useThreadWriter();
	if (threads.length === 0) return null;
	const iconButton = (
		label: string,
		tip: string,
		Icon: typeof XIcon,
		onClick: () => void,
	) => (
		<Tooltip content={tip} describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={label}
					onClick={onClick}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					<Icon aria-hidden />
				</button>
			)}
		</Tooltip>
	);
	// A reply or edit resent from an earlier page: only it goes, never the
	// box or a newer write.
	const what = (t: ThreadWriteView) =>
		t.action === "Edit"
			? "edit"
			: t.action === "New comment"
				? "comment"
				: t.action === "Verdict"
					? "verdict"
					: "reply";
	const discardButton = (t: ThreadWriteView) =>
		iconButton(`Discard ${what(t)}`, "Discard", TrashIcon, () =>
			writer.discardResumed(t.threadId),
		);
	const retryButton = (t: ThreadWriteView, action: string) => (
		<Tooltip content="Retry" describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={`Retry ${action.toLowerCase()}`}
					onClick={() => writer.retry(t.threadId)}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					<SyncIcon aria-hidden />
				</button>
			)}
		</Tooltip>
	);
	return (
		<>
			{threads.map((t) => {
				const where = writeWhere(client, writer.drafts, t.threadId);
				if (t.stalled) {
					return (
						<div
							key={t.threadId}
							role="alert"
							data-testid="write-stalled"
							className={NOTICE_RED}
						>
							<div className="flex items-start gap-2 bg-bad/10 py-1 pr-1 pl-3">
								<LabeledIcon
									icon={AlertIcon}
									label="Not posted yet, still retrying"
									className="mt-2.5 text-bad"
								/>
								<div className="min-w-0 flex-1 py-2 text-sm">
									<p className="break-words font-medium text-ink">
										{t.action} ·{" "}
										<span className="font-mono text-xs">{where}</span>
									</p>
									<p className="break-words text-bad">{t.stalled.message}</p>
								</div>
								<div className="flex flex-col">
									{retryButton(t, t.action ?? "write")}
									{t.resumed && discardButton(t)}
								</div>
							</div>
						</div>
					);
				}
				if (t.resumed && !t.delayed) {
					// Left unconfirmed by an earlier page: resent (the server finds
					// one that landed); the reviewer may let it go.
					return (
						<div
							key={t.threadId}
							role="status"
							data-testid="write-resumed"
							className="pointer-events-auto overflow-hidden rounded-lg border border-warn/50 bg-raised shadow-float"
						>
							<div className="flex items-center gap-2 bg-warn/10 py-1 pr-1 pl-3 text-sm">
								<LabeledIcon
									icon={SyncIcon}
									label={`Resending ${t.action === "Edit" ? "an edit" : t.action === "New comment" ? "a comment" : t.action === "Verdict" ? "a verdict" : "a reply"} from before`}
									className="text-warn"
								/>
								<p className="min-w-0 flex-1 break-words text-ink">
									{t.action ?? "Reply"} ·{" "}
									<span className="font-mono text-xs">{where}</span>
								</p>
								{discardButton(t)}
							</div>
						</div>
					);
				}
				return (
					<div
						key={t.threadId}
						role="status"
						data-testid="write-delayed"
						className="pointer-events-auto overflow-hidden rounded-lg border border-warn/50 bg-raised shadow-float"
					>
						<div
							className={`flex min-h-10 items-center gap-2 bg-warn/10 py-2 pl-3 text-sm ${t.resumed ? "pr-1" : "pr-3"}`}
						>
							<LabeledIcon
								icon={ClockIcon}
								label="Posting is delayed"
								className="text-warn"
							/>
							<p className="min-w-0 flex-1 break-words text-ink">
								{t.action}…
								{t.waiting && (
									<span className="block text-xs break-words text-muted">
										{t.waiting}
									</span>
								)}
								<span className="block font-mono text-xs break-words text-muted">
									{where}
								</span>
							</p>
							{t.resumed && discardButton(t)}
						</div>
					</div>
				);
			})}
		</>
	);
}
