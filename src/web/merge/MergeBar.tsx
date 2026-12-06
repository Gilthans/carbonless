import {
	GitBranchIcon,
	GitMergeIcon,
	GitMergeQueueIcon,
	PencilIcon,
	SyncIcon,
	TrashIcon,
} from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
	MAX_MERGE_BODY,
	MAX_MERGE_TITLE,
	MERGE_ARM_MS,
	METHOD_LABELS,
	type MergeFacts,
	type MergeMessage,
	type MergeMethod,
	type MergeRequest,
} from "../../shared/merge";
import {
	ApiError,
	mergeQuery,
	postMerge,
	postMergePrefs,
	refreshReview,
} from "../api";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";

const BUTTON =
	"flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-70";
const ICON_BUTTON =
	"flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";

/**
 * "Ready to merge" (CAR-454): on every page of a review, pinned at the
 * top (App's slot: it pushes the page down), whenever GitHub would let the
 * viewer merge the PR, or add it to its merge queue, now. Merge takes two
 * clicks: the first arms it (Confirm merge) for MERGE_ARM_MS, the second
 * merges; Escape, a click elsewhere or the window lapsing disarms it. The
 * method menu (only with more than one allowed) and the commit message box
 * (merge and squash) are the reviewer's choices, remembered per repo. A
 * queued PR shows its queue position and Remove from queue; a merged one
 * whose branch is left, Delete branch. Nothing shows while GitHub's answer
 * is unknown or says no.
 */
export function MergeBar() {
	const facts = useQuery(mergeQuery).data;
	if (!facts?.offer) return null;
	// A new head or offer starts the bar afresh (no arm or draft carried over).
	return <Bar key={`${facts.offer} ${facts.headOid}`} facts={facts} />;
}

function Bar({ facts }: { facts: MergeFacts }) {
	const queryClient = useQueryClient();
	const [method, setMethod] = useState<MergeMethod | null>(facts.method);
	const shown =
		method && facts.methods.includes(method) ? method : facts.method;
	const [editOpen, setEditOpen] = useState(facts.edit);
	const [drafts, setDrafts] = useState<
		Partial<Record<MergeMethod, MergeMessage>>
	>({});
	const [armed, setArmed] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	const write = useMutation({
		mutationFn: postMerge,
		onSuccess: async (after, req) => {
			queryClient.setQueryData(mergeQuery.queryKey, after);
			// The PR changed on GitHub (merged, queued): read it again.
			if (req.action !== "delete-branch") {
				await refreshReview(queryClient).catch(() => {});
			}
		},
	});
	const refresh = useMutation({
		mutationFn: async () => {
			await refreshReview(queryClient);
		},
	});

	// The arm lapses after its window, on Escape or on a click elsewhere.
	useEffect(() => {
		if (!armed) return;
		const timer = setTimeout(() => setArmed(false), MERGE_ARM_MS);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setArmed(false);
		};
		const onDown = (e: PointerEvent) => {
			if (!button.current?.contains(e.target as Node)) setArmed(false);
		};
		document.addEventListener("keydown", onKey);
		document.addEventListener("pointerdown", onDown, true);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("keydown", onKey);
			document.removeEventListener("pointerdown", onDown, true);
		};
	}, [armed]);

	const busy = write.isPending || refresh.isPending;
	const canEdit = shown === "MERGE" || shown === "SQUASH";
	const message: MergeMessage | undefined = shown
		? (drafts[shown] ?? facts.messages[shown])
		: undefined;
	const remember = (prefs: { method?: MergeMethod; edit?: boolean }) =>
		void postMergePrefs(prefs).catch(() => {});
	const send = (req: MergeRequest) => {
		setArmed(false);
		write.mutate(req);
	};
	const press = () => {
		if (busy) return;
		if (!armed) {
			write.reset();
			setArmed(true);
			return;
		}
		if (facts.offer === "enqueue") {
			send({ action: "enqueue", headOid: facts.headOid });
		} else if (shown) {
			send({
				action: "merge",
				headOid: facts.headOid,
				method: shown,
				...(canEdit && editOpen && message ? { message } : {}),
			});
		}
	};

	const error = write.error ?? refresh.error;
	const stale =
		write.error instanceof ApiError && write.error.write?.code === "stale";
	const errorRow = error && (
		<div className="mx-auto flex max-w-5xl items-center gap-2 px-3 pb-1 sm:px-6">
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
				data-testid="merge-bar"
				className="border-b border-line bg-surface"
			>
				<div className="mx-auto flex max-w-5xl items-center gap-2 px-3 py-1 sm:px-6">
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
								onClick={() => send({ action: "delete-branch" })}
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
				data-testid="merge-bar"
				className="border-b border-ok bg-ok-wash"
			>
				<div className="mx-auto flex max-w-5xl items-center gap-2 px-3 py-1 sm:px-6">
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
						onClick={() => send({ action: "dequeue" })}
						className={`${BUTTON} border border-line-strong text-ink-soft hover:bg-overlay hover:text-ink`}
					>
						{write.isPending && (
							<Spinner label="Removing from the queue" size={16} />
						)}
						<span>Remove from queue</span>
					</button>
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
			data-testid="merge-bar"
			className="border-b border-ok bg-ok-wash"
		>
			<div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1 sm:px-6">
				<BarIcon label="Ready to merge" className="text-ok">
					<GitMergeIcon size={16} aria-hidden />
				</BarIcon>
				{/* A phone keeps the icon (its name and tooltip say it) for the controls. */}
				<span className="hidden min-w-0 flex-1 truncate text-sm font-semibold text-ok sm:block">
					Ready to merge
				</span>
				<span className="ml-auto flex items-center gap-1">
					{!queue && facts.methods.length > 1 && shown && (
						<select
							aria-label="Merge method"
							data-testid="merge-method"
							value={shown}
							disabled={busy}
							onChange={(e) => {
								const next = e.target.value as MergeMethod;
								setMethod(next);
								setArmed(false);
								remember({ method: next });
							}}
							className="h-10 rounded-md border border-line-strong bg-surface px-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent"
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
						content={armed ? "Click again to merge" : action}
						describe={false}
					>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								ref={button}
								data-testid="merge-button"
								data-armed={armed || undefined}
								disabled={busy}
								onClick={press}
								className={`${BUTTON} ${
									armed
										? "bg-warn text-canvas ring-2 ring-warn ring-offset-2 ring-offset-surface"
										: "bg-ok-fill text-canvas hover:brightness-110"
								}`}
							>
								{write.isPending ? (
									<Spinner label="Merging" size={16} />
								) : queue ? (
									<GitMergeQueueIcon size={16} aria-hidden />
								) : (
									<GitMergeIcon size={16} aria-hidden />
								)}
								<span className="whitespace-nowrap">
									{armed ? confirm : action}
								</span>
							</button>
						)}
					</Tooltip>
				</span>
			</div>
			{!queue && canEdit && editOpen && shown && message && (
				<div
					data-testid="merge-message"
					className="mx-auto flex max-w-5xl flex-col gap-1 px-3 pb-2 sm:px-6"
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
