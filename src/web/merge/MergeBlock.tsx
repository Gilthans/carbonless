import {
	AlertIcon,
	EyeIcon,
	GitBranchIcon,
	GitMergeIcon,
	GitMergeQueueIcon,
	PencilIcon,
	SyncIcon,
	TrashIcon,
	XIcon,
} from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
	MAX_MERGE_BODY,
	MAX_MERGE_TITLE,
	MERGE_ARM_MS,
	MERGE_CLICK_GUARD_MS,
	MERGE_CONFIRM_MIN_MS,
	METHOD_LABELS,
	type MergeFacts,
	type MergeMessage,
	type MergeMethod,
	type MergePage,
	type MergeRequest,
	mergeBlockOn,
	shownHeadFor,
} from "../../shared/merge";
import type { SessionInfo } from "../../shared/types";
import {
	ApiError,
	fetchMergeFacts,
	mergeQuery,
	postMerge,
	postMergePrefs,
	refreshReview,
	reviewQuery,
	sessionQuery,
} from "../api";
import {
	parseComparison,
	reviewTargetOf,
	type Viewing,
} from "../files/comparison";
import { parseFilesSearch } from "../files/landing";
import { useReviewId } from "../reviewId";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";

const BUTTON =
	"flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-70";
const ICON_BUTTON =
	"flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";

/**
 * The merge block (CAR-454): a block inside the page, never a bar at the
 * top (the owner, 2026-12-07: "It should appear above "What it does" in
 * Overview, under the progress bar in "Files changed", and instead of the
 * "GitHub: ready to merge" in the Final Verdict screen. It should be a
 * block, not an actual banner at the top"). It shows whenever GitHub would
 * let the viewer merge the PR, or add it to its merge queue, now. Merge
 * takes two clicks: the first asks to confirm at once (Confirm merge), the
 * second merges; Escape or a click elsewhere takes it back. The first
 * click also reads GitHub again: until that answers, Confirm merge shows a
 * spinner and takes no click (CAR-571); it is then armed for MERGE_ARM_MS,
 * only if GitHub still offers this on this head and what would be sent (the
 * method, the message) is still what was asked (a failed check says so,
 * unarmed). A confirm counts only when its press began on the armed button,
 * MERGE_CONFIRM_MIN_MS or more after the press before it (startPress); a
 * held key's repeat never does. The merge goes on the head the page shows
 * (shownHeadFor): when GitHub's head is another, the block says the head
 * moved (View, Refresh) and offers no Merge. The method menu (only with
 * more than one allowed) and the commit message box (merge and squash) are
 * the reviewer's choices, remembered per repo. A queued PR shows its queue
 * position and Remove from queue; a merged one whose branch is left,
 * Delete branch. The PR's author sees it on all three pages, anyone else
 * on the Final Verdict only (mergeBlockOn). Nothing shows while GitHub's
 * answer is unknown or says no: then `replaces` (the Final Verdict's GitHub line) shows instead; a
 * merged PR's Delete branch shows under it.
 */
export function MergeBlock(props: {
	/** Which page it sits on: only the Final Verdict's for a non-author. */
	page: MergePage;
	replaces?: ReactNode;
	className?: string;
}) {
	const shown = useMergeShown();
	if (!shown || !mergeBlockOn(props.page, shown.facts.yours)) {
		return <>{props.replaces}</>;
	}
	const { facts, shownHead } = shown;
	const block = (
		<div className={props.className}>
			{/* A new head or offer starts the block afresh (no arm or draft carried over). */}
			<Bar
				key={`${facts.offer} ${facts.headOid} ${shownHead}`}
				facts={facts}
				shownHead={shownHead}
			/>
		</div>
	);
	if (facts.offer === "delete-branch") {
		return (
			<>
				{props.replaces}
				{block}
			</>
		);
	}
	return block;
}

/** What the block shows, and on which head; null: nothing. */
function useMergeShown(): { facts: MergeFacts; shownHead: string } | null {
	const facts = useQuery(mergeQuery).data;
	const session = useQuery(sessionQuery).data;
	// Files changed may show another head than the session's (`?head=`):
	// only on that page, as it parses its own address.
	const onFiles = useRouterState({
		select: (s) => FILES_PATH.test(s.location.pathname),
	});
	const search = useRouterState({
		select: (s) => s.location.search as Record<string, unknown>,
	});
	const viewing =
		onFiles && session
			? parseComparison(parseFilesSearch(search), session).viewing
			: null;
	const viewed = session ? headOf(viewing, session) : null;
	// Shown only once its diff is on the page (its review read answered).
	const diff = useQuery({
		...reviewQuery(reviewTargetOf(viewing, session)),
		enabled: false,
	});
	if (!facts?.offer || !session) return null;
	return {
		facts,
		shownHead: shownHeadFor(
			session.snapshotHead,
			viewed && diff.isSuccess ? viewed : null,
			facts.headOid,
		),
	};
}

/** Files changed's address (`/r/<id>/files`). */
const FILES_PATH = /^\/r\/[^/]+\/files\/?$/;

/** The commit a Files changed comparison target shows. */
function headOf(viewing: Viewing | null, session: SessionInfo): string | null {
	if (!viewing) return null;
	if (viewing.kind === "head") return viewing.oid;
	return (
		session.patchsets.find((p) => p.number === viewing.number)?.head ?? null
	);
}

function Bar({ facts, shownHead }: { facts: MergeFacts; shownHead: string }) {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const id = useReviewId();
	const [method, setMethod] = useState<MergeMethod | null>(facts.method);
	const shown =
		method && facts.methods.includes(method) ? method : facts.method;
	const [editOpen, setEditOpen] = useState(facts.edit);
	const [drafts, setDrafts] = useState<
		Partial<Record<MergeMethod, MergeMessage>>
	>({});
	/** What the first click asked to confirm (the write, as JSON); null: nothing. */
	const [asked, setAsked] = useState<string | null>(null);
	/** The first click's read of GitHub is out (S2): no confirm until it answers. */
	const [checking, setChecking] = useState(false);
	/** Which first click's read counts: an answer to an earlier one is dropped. */
	const check = useRef(0);
	/** When the button was last pressed (the page's clock). */
	const pressedAt = useRef(0);
	/** Whether the press under way may confirm (startPress); null: none is. */
	const mayConfirm = useRef<boolean | null>(null);
	/** When this bar appeared: its one-click buttons ignore clicks this soon. */
	const shownAt = useRef(Date.now());
	const alive = useRef(true);
	useEffect(() => {
		// Set here too: StrictMode runs the cleanup, then this, on one instance.
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	/** The first click's check of GitHub failed: said in place, not armed. */
	const [checkError, setCheckError] = useState<string | null>(null);
	const button = useRef<HTMLButtonElement | null>(null);
	const write = useMutation({
		mutationFn: postMerge,
		onSuccess: async (after, req) => {
			// A read that started before the write must not land after it
			// with the old facts (a poll, a Refresh's re-read).
			await queryClient.cancelQueries({ queryKey: mergeQuery.queryKey });
			queryClient.setQueryData(mergeQuery.queryKey, after);
			// The PR changed on GitHub (merged, queued): read it again.
			if (req.action !== "delete-branch") {
				await refreshReview(queryClient).catch(() => {});
			}
		},
		// A write that may have landed (no answer): read GitHub again.
		onError: () =>
			void queryClient.invalidateQueries({ queryKey: mergeQuery.queryKey }),
	});
	const refresh = useMutation({
		mutationFn: async () => {
			await refreshReview(queryClient);
		},
	});

	/** What a confirm would send, going on `f`. */
	const writeFor = (f: MergeFacts): MergeRequest | null => {
		if (f.offer === "enqueue") return { action: "enqueue", headOid: shownHead };
		const by = method && f.methods.includes(method) ? method : f.method;
		if (!by) return null;
		const message =
			editOpen && by !== "REBASE" ? (drafts[by] ?? f.messages[by]) : undefined;
		return {
			action: "merge",
			headOid: shownHead,
			method: by,
			...(message ? { message } : {}),
		};
	};
	const toSend = writeFor(facts);
	const asking = JSON.stringify(toSend);
	const confirming = asked === asking;
	const armed = confirming && !checking;
	// What would be sent is no longer what was asked: the question is over.
	useEffect(() => {
		if (asked !== null && asked !== asking) setAsked(null);
	}, [asked, asking]);

	// Escape or a click elsewhere takes the question back, checked or not.
	useEffect(() => {
		if (!confirming) return;
		const dismiss = () => {
			setAsked(null);
			if (!checking) return;
			check.current++;
			setChecking(false);
			// The check cancelled the page's own read: ask it again.
			void queryClient.invalidateQueries({ queryKey: mergeQuery.queryKey });
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") dismiss();
		};
		const onDown = (e: PointerEvent) => {
			if (!button.current?.contains(e.target as Node)) dismiss();
		};
		document.addEventListener("keydown", onKey);
		document.addEventListener("pointerdown", onDown, true);
		return () => {
			document.removeEventListener("keydown", onKey);
			document.removeEventListener("pointerdown", onDown, true);
		};
	}, [confirming, checking, queryClient]);
	// The arm lapses after its window, which starts once GitHub has answered.
	useEffect(() => {
		if (!armed) return;
		const timer = setTimeout(() => setAsked(null), MERGE_ARM_MS);
		return () => clearTimeout(timer);
	}, [armed]);

	const busy = write.isPending || refresh.isPending || checking;
	/** A one-click button's click right after the bar appeared: ignored (S1). */
	const tooSoon = () => Date.now() - shownAt.current < MERGE_CLICK_GUARD_MS;
	const canEdit = shown === "MERGE" || shown === "SQUASH";
	const message: MergeMessage | undefined = shown
		? (drafts[shown] ?? facts.messages[shown])
		: undefined;
	const remember = (prefs: { method?: MergeMethod; edit?: boolean }) =>
		void postMergePrefs(prefs).catch(() => {});
	const send = (req: MergeRequest) => {
		setAsked(null);
		write.mutate(req);
	};
	/** Asks to confirm, and reads GitHub again: armed only if it still offers this same write, on the head shown. */
	const ask = async () => {
		const mine = ++check.current;
		write.reset();
		setCheckError(null);
		setAsked(asking);
		setChecking(true);
		// Its own read, started now: never one a focus or poll began before.
		await queryClient.cancelQueries({ queryKey: mergeQuery.queryKey });
		let now: MergeFacts | null = null;
		try {
			now = await fetchMergeFacts(true);
		} catch {
			now = null;
		}
		if (!alive.current || check.current !== mine) return;
		setChecking(false);
		// Couldn't tell: the bar stays as it was, saying so.
		if (!now || now.error) {
			setAsked(null);
			setCheckError("Couldn't check GitHub");
			return;
		}
		// Changed: the bar is anew (its key), or gone.
		queryClient.setQueryData(mergeQuery.queryKey, now);
		if (
			now.offer !== facts.offer ||
			now.headOid !== shownHead ||
			JSON.stringify(writeFor(now)) !== asking
		) {
			setAsked(null);
		}
	};
	/**
	 * A press begins (mouse, touch, Enter or Space down): it may confirm only
	 * on the armed button, and not soon after the press before it, whatever
	 * that one did. So steady clicking never merges, nor does a press begun
	 * while GitHub was checked and released after.
	 */
	const startPress = () => {
		const now = Date.now();
		mayConfirm.current =
			armed && now - pressedAt.current >= MERGE_CONFIRM_MIN_MS;
		pressedAt.current = now;
	};
	const press = () => {
		// A click with no press before it (assistive technology) is its own.
		if (mayConfirm.current === null) startPress();
		const confirms = mayConfirm.current;
		mayConfirm.current = null;
		// The guard runs from the release too, however long the press was held.
		pressedAt.current = Date.now();
		if (busy) return;
		if (!armed) void ask();
		else if (confirms && toSend) send(toSend);
	};

	const error =
		write.error ?? refresh.error ?? (checkError ? new Error(checkError) : null);
	const stale =
		write.error instanceof ApiError && write.error.write?.code === "stale";
	const errorRow = error && (
		<div className="flex items-center gap-2 px-2 pb-1.5 sm:px-3">
			<span
				role="alert"
				data-testid="merge-error"
				className="min-w-0 flex-1 text-sm break-words text-bad"
			>
				{error.message}
			</span>
			{stale && (
				<Tooltip content="Refresh" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Refresh"
							data-testid="merge-refresh"
							disabled={busy}
							onClick={() => {
								write.reset();
								refresh.mutate();
							}}
							className={ICON_BUTTON}
						>
							{refresh.isPending ? (
								<Spinner label="Refreshing" size={16} />
							) : (
								<SyncIcon aria-hidden />
							)}
						</button>
					)}
				</Tooltip>
			)}
		</div>
	);

	if (facts.offer === "delete-branch") {
		return (
			<section
				aria-label="Merged"
				aria-busy={busy || undefined}
				data-testid="merge-block"
				className="rounded-xl border border-line bg-surface"
			>
				<div className="flex flex-wrap items-center gap-2 px-2 py-1.5 sm:px-3">
					<BarIcon label="Merged" className="text-done">
						<GitMergeIcon size={16} aria-hidden />
					</BarIcon>
					<span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-muted">
						<GitBranchIcon size={14} aria-hidden className="shrink-0" />
						<span data-testid="merge-branch" className="truncate font-mono">
							{facts.branch}
						</span>
					</span>
					<Tooltip
						content={`Delete ${facts.branch ?? "the branch"}`}
						describe={false}
					>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								data-testid="merge-delete-branch"
								disabled={busy}
								onClick={() => {
									if (!tooSoon()) send({ action: "delete-branch" });
								}}
								className={`${BUTTON} border border-line-strong text-ink-soft hover:bg-overlay hover:text-ink`}
							>
								{write.isPending ? (
									<Spinner label="Deleting the branch" size={16} />
								) : (
									<TrashIcon size={16} aria-hidden />
								)}
								<span>Delete branch</span>
							</button>
						)}
					</Tooltip>
				</div>
				{errorRow}
			</section>
		);
	}

	if (facts.offer === "queued") {
		const { position, state } = facts.queue ?? { position: null, state: "" };
		const label = position === null ? "Queued" : `Queued #${position}`;
		return (
			<section
				aria-label="Merge queue"
				aria-busy={busy || undefined}
				data-testid="merge-block"
				className="rounded-xl border border-ok bg-ok-wash"
			>
				<div className="flex flex-wrap items-center gap-2 px-2 py-1.5 sm:px-3">
					<BarIcon label="In the merge queue" className="text-ok">
						<GitMergeQueueIcon size={16} aria-hidden />
					</BarIcon>
					<span
						data-testid="merge-queue-state"
						className="min-w-0 flex-1 truncate text-sm font-semibold text-ok"
						title={state ? stateLabel(state) : undefined}
					>
						{label}
						{state && (
							<span className="ml-2 font-normal text-muted">
								{stateLabel(state)}
							</span>
						)}
					</span>
					<button
						type="button"
						data-testid="merge-dequeue"
						disabled={busy}
						onClick={() => {
							if (!tooSoon()) send({ action: "dequeue" });
						}}
						className={`${BUTTON} border border-line-strong text-ink-soft hover:bg-overlay hover:text-ink`}
					>
						{write.isPending ? (
							<Spinner label="Removing from the queue" size={16} />
						) : (
							<XIcon size={16} aria-hidden />
						)}
						<span>Remove from queue</span>
					</button>
				</div>
				{errorRow}
			</section>
		);
	}

	if (facts.headOid !== shownHead) {
		// GitHub's head isn't the one the page shows: no Merge on it (B1).
		return (
			<section
				aria-label="Head moved"
				aria-busy={busy || undefined}
				data-testid="merge-block"
				data-moved=""
				className="rounded-xl border border-line bg-surface"
			>
				<div className="flex flex-wrap items-center gap-2 px-2 py-1.5 sm:px-3">
					<BarIcon label="Head moved" className="text-warn">
						<AlertIcon size={16} aria-hidden />
					</BarIcon>
					<span className="min-w-0 flex-1 truncate text-sm text-muted">
						Head moved
					</span>
					<Tooltip content="View the new head" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								data-testid="merge-view-head"
								onClick={() =>
									void navigate({
										to: "/r/$id/files",
										params: { id },
										search: { head: facts.headOid },
									})
								}
								className={`${BUTTON} border border-line-strong text-ink-soft hover:bg-overlay hover:text-ink`}
							>
								<EyeIcon size={16} aria-hidden />
								<span>View</span>
							</button>
						)}
					</Tooltip>
					<Tooltip content="Refresh" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-label="Refresh"
								data-testid="merge-refresh-head"
								disabled={busy}
								onClick={() => refresh.mutate()}
								className={ICON_BUTTON}
							>
								{refresh.isPending ? (
									<Spinner label="Refreshing" size={16} />
								) : (
									<SyncIcon aria-hidden />
								)}
							</button>
						)}
					</Tooltip>
				</div>
				{errorRow}
			</section>
		);
	}

	const queue = facts.offer === "enqueue";
	const action = queue ? "Merge when ready" : "Merge";
	const confirm = queue ? "Confirm" : "Confirm merge";
	return (
		<section
			aria-label="Ready to merge"
			aria-busy={busy || undefined}
			data-testid="merge-block"
			className="rounded-xl border border-ok bg-ok-wash"
		>
			<div className="flex flex-wrap items-center gap-2 px-2 py-1.5 sm:px-3">
				<BarIcon label="Ready to merge" className="text-ok">
					<GitMergeIcon size={16} aria-hidden />
				</BarIcon>
				{/* A phone keeps the icon (its name and tooltip say it) for the controls. */}
				<span className="hidden min-w-0 flex-1 truncate text-sm font-semibold text-ok sm:block">
					Ready to merge
				</span>
				<span className="ml-auto flex min-w-0 items-center gap-1">
					{!queue && facts.methods.length > 1 && shown && (
						<select
							aria-label="Merge method"
							data-testid="merge-method"
							value={shown}
							disabled={busy}
							onChange={(e) => {
								const next = e.target.value as MergeMethod;
								setMethod(next);
								remember({ method: next });
							}}
							className="h-10 min-w-0 max-w-[6.5rem] shrink rounded-md border border-line-strong bg-surface px-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent sm:max-w-none"
						>
							{facts.methods.map((m) => (
								<option key={m} value={m}>
									{METHOD_LABELS[m]}
								</option>
							))}
						</select>
					)}
					{!queue && facts.methods.length === 1 && shown && (
						<span
							data-testid="merge-method-only"
							className="px-1 text-sm text-muted"
						>
							{METHOD_LABELS[shown]}
						</span>
					)}
					{!queue && canEdit && (
						<Tooltip content="Edit commit message" describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									aria-label="Edit commit message"
									aria-expanded={editOpen}
									data-testid="merge-edit"
									disabled={busy}
									onClick={() => {
										setEditOpen(!editOpen);
										remember({ edit: !editOpen });
									}}
									className={`${ICON_BUTTON} ${editOpen ? "bg-overlay text-ink" : ""}`}
								>
									<PencilIcon size={16} aria-hidden />
								</button>
							)}
						</Tooltip>
					)}
					<Tooltip
						content={
							armed
								? "Click again to merge"
								: checking
									? "Checking GitHub"
									: action
						}
						describe={false}
					>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								ref={(el) => {
									button.current = el;
									trigger.ref(el);
								}}
								aria-label={confirming ? confirm : action}
								data-testid="merge-button"
								data-armed={armed || undefined}
								// Checking, it keeps the focus for the confirm (press ignores clicks).
								disabled={busy && !checking}
								aria-disabled={checking || undefined}
								onPointerDown={startPress}
								onClick={press}
								onKeyDown={(e) => {
									trigger.onKeyDown(e);
									if (e.key !== "Enter" && e.key !== " ") return;
									// A held key's repeats never confirm.
									if (e.repeat) e.preventDefault();
									else startPress();
								}}
								// Its width is kept armed or not: no wrap, no jump (S3).
								className={`${BUTTON} aria-disabled:opacity-70 ${
									queue ? "min-w-[11rem]" : "min-w-[7rem] sm:min-w-[10rem]"
								} ${
									confirming
										? "bg-warn text-canvas ring-2 ring-warn ring-offset-2 ring-offset-surface"
										: "bg-ok-fill text-canvas hover:brightness-110"
								}`}
							>
								{write.isPending ? (
									<Spinner label="Merging" size={16} />
								) : checking ? (
									<Spinner label="Checking" size={16} />
								) : queue ? (
									<GitMergeQueueIcon size={16} aria-hidden />
								) : (
									<GitMergeIcon size={16} aria-hidden />
								)}
								<span className="whitespace-nowrap">
									{confirming ? (
										queue ? (
											confirm
										) : (
											<>
												Confirm<span className="hidden sm:inline"> merge</span>
											</>
										)
									) : (
										action
									)}
								</span>
							</button>
						)}
					</Tooltip>
				</span>
			</div>
			{!queue && canEdit && editOpen && shown && message && (
				<div
					data-testid="merge-message"
					className="flex flex-col gap-1 px-2 pb-2 sm:px-3"
				>
					<input
						aria-label="Commit title"
						data-testid="merge-title"
						value={message.title}
						maxLength={MAX_MERGE_TITLE}
						disabled={busy}
						onChange={(e) =>
							setDrafts({
								...drafts,
								[shown]: { ...message, title: e.target.value },
							})
						}
						className="h-10 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent"
					/>
					<textarea
						aria-label="Commit message"
						data-testid="merge-body"
						value={message.body}
						maxLength={MAX_MERGE_BODY}
						rows={3}
						disabled={busy}
						onChange={(e) =>
							setDrafts({
								...drafts,
								[shown]: { ...message, body: e.target.value },
							})
						}
						className="w-full min-w-0 resize-y rounded-md border border-line-strong bg-surface px-2 py-1 font-mono text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent"
					/>
				</div>
			)}
			{errorRow}
		</section>
	);
}

/** The bar's leading icon: a tooltip and an accessible name. */
function BarIcon(props: {
	label: string;
	className: string;
	children: React.ReactNode;
}) {
	return (
		<Tooltip content={props.label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={props.label}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className={`-mx-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-sm focus-visible:outline-2 focus-visible:outline-accent ${props.className}`}
				>
					{props.children}
				</span>
			)}
		</Tooltip>
	);
}

/** GitHub's merge queue entry states, in a word or two. */
function stateLabel(state: string): string {
	switch (state) {
		case "QUEUED":
			return "Waiting";
		case "AWAITING_CHECKS":
			return "Checks running";
		case "MERGEABLE":
			return "Merging soon";
		case "UNMERGEABLE":
			return "Can't merge";
		case "LOCKED":
			return "Locked";
		default:
			return state.toLowerCase();
	}
}
