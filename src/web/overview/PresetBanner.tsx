import {
	BookmarkIcon,
	BookmarkSlashIcon,
	SyncIcon,
	UndoIcon,
} from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { GALLERY_TEXT } from "../../shared/preset/marker";
import type { PresetInfo } from "../../shared/types";
import {
	PRESET_WRITE_KEY,
	postPresetReset,
	postPresetRetry,
	presetQuery,
	sessionQuery,
	triageQuery,
} from "../api";
import { ConfirmPopover } from "../ConfirmPopover";
import { usePageActive } from "../pageActive";
import { RelativeTime } from "../RelativeTime";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { LabeledIcon } from "./parts";

/*
 * PR presets (CAR-334): the Overview's banner on a review whose PR carries
 * a preset. It telegraphs that its patch sets and marks were pre-made (not
 * dismissable: principle 2's approved departure holds only with it), says
 * what didn't apply, and offers Reset to preset when the review differs
 * from the preset, or Try again when it couldn't load.
 */

export const PRESET_ICON_LABEL = "Patch sets and marks from the PR's preset";

/** Whether the banner offers Reset to preset. */
const presetResettable = (p: PresetInfo): boolean =>
	p.state === "available" ||
	(p.state === "applied" &&
		(p.changed ||
			p.updated === true ||
			// GitHub may not have answered for its sources: a Reset asks again.
			p.dropped.some((d) => d.triage) ||
			(p.patchsets !== null && p.patchsets.applied < p.patchsets.of)));

/** "2 marks and 1 triage didn't apply". */
function droppedText(dropped: PresetInfo["dropped"]): string {
	const triages = dropped.filter((d) => d.triage).length;
	const marks = dropped.length - triages;
	const of = (n: number, one: string) =>
		n === 0 ? [] : [`${n} ${one}${n === 1 ? "" : "s"}`];
	return `${[...of(marks, "mark"), ...of(triages, "triage")].join(" and ")} didn't apply`;
}

/** Whether the banner shows a warning (the stamp by the graph turns warn too). */
export const presetWarns = (p: PresetInfo): boolean =>
	p.state === "error" ||
	p.dropped.length > 0 ||
	(p.patchsets !== null && p.patchsets.applied < p.patchsets.of);

/**
 * The preset's case name, small and muted at the bottom (the owner,
 * 2026-12-08: "put down the <case> in gray at the bottom for debug").
 * Text only; a long name wraps, never widens the page.
 */
function PresetCase(props: { name: string; className?: string }): ReactNode {
	return (
		<span
			data-testid="preset-case"
			className={`block min-w-0 text-xs text-muted [overflow-wrap:anywhere] ${props.className ?? ""}`}
		>
			{props.name}
		</span>
	);
}

/** The stamp's tooltip: the banner's sentence, the case below it. */
export function PresetTip(props: { name: string }): ReactNode {
	return (
		<>
			<span className="block">{GALLERY_TEXT}</span>
			<PresetCase name={props.name} className="mt-1" />
		</>
	);
}

const button =
	"flex min-h-10 shrink-0 items-center gap-1.5 rounded-md border px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60";

function Chip(props: {
	tip: ReactNode;
	children: ReactNode;
	warn?: boolean;
	testId?: string;
}) {
	return (
		<Tooltip content={props.tip}>
			{(trigger) => (
				// A 40 px tap target around the chip: its tooltip is the only
				// way to read what it says (principle 5).
				<span
					{...trigger}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					data-testid={props.testId}
					className="inline-flex min-h-10 min-w-0 cursor-help items-center rounded focus-visible:outline-2 focus-visible:outline-accent"
				>
					<span
						className={`min-w-0 rounded px-1.5 py-0.5 text-xs break-all ${
							props.warn
								? "bg-warn/15 font-medium text-warn"
								: "bg-overlay font-mono text-ink"
						}`}
					>
						{props.children}
					</span>
				</span>
			)}
		</Tooltip>
	);
}

/**
 * Where a Reset lands: the new review's Overview, the URL's other params
 * kept (the access key), never a comparison naming the old review's
 * patch sets. The same from every page the banner is on.
 */
export function resetLanding(id: string): string {
	const params = new URLSearchParams(window.location.search);
	params.delete("ps");
	params.delete("from");
	const search = params.toString();
	return `/r/${id}${search ? `?${search}` : ""}`;
}

/**
 * The preset's banner: the same component, state and actions on the
 * Overview, under the Files page's progress bar and on the Final Verdict
 * page. `className` places it (a margin), only when it shows.
 */
export function PresetBanner(props: { className?: string } = {}): ReactNode {
	const session = useQuery(sessionQuery);
	const fresh = useQuery({
		...presetQuery,
		enabled: Boolean(session.data?.preset),
	});
	const client = useQueryClient();
	const active = usePageActive();
	// A newer session (Refresh, the head check) may say more (a rebuilt
	// preset): its facts read again, never on the first mount. Every kept
	// page has a banner: the one showing asks. A hidden one asks once it
	// shows, unless an answer newer than the session is already in.
	const sessionAt = session.dataUpdatedAt;
	const seenAt = useRef(sessionAt);
	const freshAt = fresh.dataUpdatedAt;
	const refetch = fresh.refetch;
	const hasPreset = Boolean(session.data?.preset);
	useEffect(() => {
		if (!active || seenAt.current === sessionAt) return;
		seenAt.current = sessionAt;
		// Only a review with a preset asks (refetch ignores `enabled`).
		if (hasPreset && freshAt <= sessionAt) void refetch();
	}, [active, sessionAt, freshAt, refetch, hasPreset]);
	const [asking, setAsking] = useState(false);
	const resetButton = useRef<HTMLButtonElement>(null);
	const reset = useMutation({
		mutationKey: PRESET_WRITE_KEY,
		mutationFn: postPresetReset,
		onSuccess: ({ id }) => {
			// A new review: the page loads it afresh. Applying until it goes.
			window.location.assign(resetLanding(id));
			return new Promise<void>(() => {});
		},
	});
	const retry = useMutation({
		mutationKey: PRESET_WRITE_KEY,
		mutationFn: postPresetRetry,
		onSuccess: (info) => {
			client.setQueryData(sessionQuery.queryKey, info);
			client.setQueryData(presetQuery.queryKey, info.preset ?? null);
			void client.invalidateQueries();
			// Applying until its triage is in: never "not yet triaged" before it.
			return client.invalidateQueries(
				{ queryKey: triageQuery.queryKey, exact: true },
				{ cancelRefetch: false },
			);
		},
	});
	if (session.isPending || !session.data?.preset) return null;
	const p: PresetInfo =
		(fresh.data === undefined ? null : fresh.data) ?? session.data.preset;
	const busy = reset.isPending || retry.isPending;
	const error = p.state === "error";
	const failure = (reset.error ?? retry.error) as Error | null;
	const frame = error
		? "border-warn/50 bg-warn/10"
		: "border-accent/40 bg-accent/10";
	const actions = p.actions !== false;
	const resettable = actions && presetResettable(p);
	// The rebuilt check, or the facts read again (a mark made on Files
	// since): Reset's slot spins until the answer, never reads unchanged.
	const checking =
		actions &&
		!resettable &&
		p.state === "applied" &&
		(p.updated === null || fresh.isFetching);
	const Icon = error ? BookmarkSlashIcon : BookmarkIcon;
	const dropped = p.dropped.length;
	const partial =
		p.patchsets !== null && p.patchsets.applied < p.patchsets.of
			? p.patchsets
			: null;
	return (
		<section
			aria-label="Preset"
			aria-busy={busy ? "true" : undefined}
			data-testid="preset-banner"
			className={`relative flex min-h-12 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-3 py-1 ${frame} ${props.className ?? ""}`}
		>
			{busy && (
				// Laid over the banner: its height kept, nothing below moves.
				<span className="absolute inset-0 z-10 rounded-lg bg-surface">
					<span
						className={`flex h-full items-center rounded-lg px-3 ${error ? "bg-warn/10" : "bg-accent/10"}`}
					>
						<Spinner label="Applying preset…">
							<span className="text-sm text-ink">Applying preset…</span>
						</Spinner>
					</span>
				</span>
			)}
			{/* Covered while busy: hidden from assistive tech too. */}
			<div
				className="contents"
				data-testid="preset-banner-content"
				aria-hidden={busy ? true : undefined}
			>
				<LabeledIcon
					icon={Icon}
					label={PRESET_ICON_LABEL}
					className={error ? "text-warn" : "text-accent"}
				/>
				{error ? (
					<span className="text-sm font-semibold text-ink">
						Preset couldn't load
						{p.error ? (
							<span className="font-normal text-muted">: {p.error}</span>
						) : null}
					</span>
				) : (
					<>
						<span className="min-w-0 flex-1 text-sm font-semibold text-ink">
							{p.state === "available" ? "Preset available" : GALLERY_TEXT}
						</span>
						<Chip
							tip={
								p.commit ? (
									<>
										{p.commit}
										{p.appliedAt !== null && (
											<>
												{" · "}
												<RelativeTime
													iso={new Date(p.appliedAt).toISOString()}
												/>
											</>
										)}
									</>
								) : (
									p.name
								)
							}
						>
							{p.name}
						</Chip>
						{p.state === "applied" && p.changed && (
							<span className="text-sm text-muted">· changed</span>
						)}
						{p.state === "applied" && p.updated === true && (
							<span className="text-sm text-muted">· preset updated</span>
						)}
						{p.replacedBy && (
							<>
								<span className="text-sm text-muted">· replaced</span>
								<a
									href={resetLanding(p.replacedBy)}
									className="inline-flex min-h-10 items-center rounded-md px-1 text-sm font-medium text-link underline hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
								>
									Current review
								</a>
							</>
						)}
						{dropped > 0 && (
							<Chip
								warn
								testId="preset-dropped"
								tip={
									<ul>
										{p.dropped.map((d) => (
											<li key={`${d.patchset} ${d.file} ${d.line} ${d.why}`}>
												PS{d.patchset}
												{d.triage ? " triage" : ""}
												{d.file ? ` ${d.file}` : ""}
												{d.line ? `: ${d.line}` : ""} ({d.why})
											</li>
										))}
									</ul>
								}
							>
								{droppedText(p.dropped)}
							</Chip>
						)}
						{partial && (
							<Chip warn tip="The preset applied in part">
								PS{partial.applied} of {partial.of}
							</Chip>
						)}
					</>
				)}
				{failure && (
					<Chip warn tip={failure.message}>
						{failure.message}
					</Chip>
				)}
				<span
					// Reset's slot holds its 40 px whenever the banner can act, so
					// the checking spinner coming and going moves nothing.
					className={`ml-auto flex items-center ${actions ? "min-h-10 min-w-10" : ""} ${busy ? "invisible" : ""}`}
				>
					{error && actions ? (
						<button
							type="button"
							onClick={() => retry.mutate()}
							className={`${button} border-warn/60 text-ink hover:bg-warn/15`}
						>
							<SyncIcon size={16} aria-hidden />
							Try again
						</button>
					) : resettable ? (
						<button
							ref={resetButton}
							type="button"
							onClick={() => setAsking(true)}
							className={`${button} border-accent/60 text-ink hover:bg-accent/15`}
						>
							<UndoIcon size={16} aria-hidden />
							Reset to preset
						</button>
					) : checking ? (
						<span className="flex min-h-10 items-center px-3">
							<Spinner label="Checking the preset" />
						</span>
					) : null}
				</span>
				<PresetCase name={p.name} className="basis-full pb-1" />
			</div>
			{asking && (
				<ConfirmPopover
					anchor={resetButton}
					title="Reset to preset?"
					testId="preset-reset-confirm"
					note={
						<>
							<p>
								Your marks, patch sets and triage go back to the preset's.
								GitHub comments and verdicts stay.
							</p>
							{p.otherReviewers && <p>Other reviewers here start over too.</p>}
						</>
					}
					confirm={{
						label: "Reset",
						icon: UndoIcon,
						tone: "accent",
						testId: "preset-reset-yes",
					}}
					onCancel={() => {
						setAsking(false);
						resetButton.current?.focus({ preventScroll: true });
					}}
					onConfirm={() => {
						setAsking(false);
						reset.mutate();
					}}
				/>
			)}
		</section>
	);
}
