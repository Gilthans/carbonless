import { AlertIcon, SparkleFillIcon } from "@primer/octicons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { OverviewSettings } from "../../shared/triage";
import { Spinner, SpinnerIcon } from "../Spinner";
import {
	analyzeBacklog,
	BACKLOG_KEY,
	backlogQuery,
	OVERVIEW_SETTINGS_KEY,
	type OverviewChange,
} from "../triage/overviewSettingsApi";
import { BUTTON, SwitchTrack } from "./parts";

/**
 * Global settings' "Analyze new PRs automatically" (CAR-604, mockup 6): off
 * by default, since it spends the reviewer's tokens, and only with an agent.
 * The PRs that wait as it goes on aren't analyzed: once they are counted,
 * "Analyze the N waiting" offers to, in one row that keeps its place.
 */

const NAME = "Analyze new PRs automatically";

export function AutoAnalysis(props: {
	settings: OverviewSettings;
	write: (change: OverviewChange) => Promise<OverviewSettings>;
}) {
	const { auto, agent } = props.settings;
	const client = useQueryClient();
	/** The value being saved. */
	const [pending, setPending] = useState<boolean | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const toggle = useRef<HTMLButtonElement>(null);
	const on = pending ?? auto;
	// Left on while the agent is gone, it can still be turned off.
	const off = pending !== null || (!agent && !auto);
	const choose = () => {
		if (off) return;
		setFailed(null);
		setPending(!auto);
		// What waited the last time it went on says nothing of this one.
		client.removeQueries({ queryKey: BACKLOG_KEY });
		props
			.write({ auto: !auto })
			.catch((error: Error) => setFailed(error.message))
			.finally(() => setPending(null));
	};
	const id = "overview-auto-name";
	return (
		<section data-testid="overview-auto" aria-labelledby={id}>
			<div className="flex items-start gap-2">
				<span className="relative flex shrink-0">
					<button
						ref={toggle}
						type="button"
						role="switch"
						aria-checked={on}
						aria-labelledby={id}
						aria-describedby={
							agent ? "overview-auto-what" : "overview-auto-why"
						}
						aria-disabled={off || undefined}
						aria-busy={pending !== null || undefined}
						onClick={choose}
						className={`-ml-2 flex h-10 min-w-10 items-center justify-center rounded-md px-2 focus-visible:outline-2 focus-visible:outline-accent ${
							off ? "cursor-default opacity-60" : "hover:bg-overlay"
						}`}
					>
						<SwitchTrack on={on} hidden={pending !== null} />
					</button>
					{pending !== null && (
						<span className="pointer-events-none absolute inset-0 flex items-center justify-center">
							<Spinner label={`Saving ${NAME}`} />
						</span>
					)}
				</span>
				<div className="min-w-0 py-2.5">
					<h3 id={id} className="font-semibold text-ink">
						{NAME}
					</h3>
					<p id="overview-auto-what" className="text-muted">
						Your agent analyzes every new PR waiting on you, with your tokens,
						then stops. Your own PRs are skipped.
					</p>
					{!agent && (
						<p
							id="overview-auto-why"
							data-testid="overview-auto-why"
							className="mt-1 flex items-start gap-1.5 text-warn"
						>
							<AlertIcon size={14} aria-hidden className="mt-0.5 shrink-0" />
							{auto
								? "Paused: no agent is configured"
								: "No agent is configured"}
						</p>
					)}
				</div>
			</div>
			{failed && (
				<p
					role="alert"
					data-testid="overview-auto-error"
					className="flex min-h-10 items-center gap-2 text-bad"
				>
					<AlertIcon size={14} aria-hidden className="shrink-0" />
					<span className="min-w-0 break-words">Not saved: {failed}</span>
				</p>
			)}
			{auto && on && agent && <Backlog toggle={toggle} />}
		</section>
	);
}

/** What waited as the setting went on: counted, offered, or none left. */
function Backlog(props: { toggle: RefObject<HTMLButtonElement | null> }) {
	const client = useQueryClient();
	const read = useQuery(backlogQuery);
	const [queueing, setQueueing] = useState(false);
	const [failed, setFailed] = useState<string | null>(null);
	const waiting = read.data?.waiting ?? 0;
	const counting = read.isPending || read.data?.counting === true;
	const error = read.isError
		? read.error.message
		: read.data?.error
			? `${read.data.error}. Tried again within 5 minutes`
			: null;
	/** crb says the setting does nothing: off by now, elsewhere. The settings say so too, read again. */
	const over = read.data === null;
	useEffect(() => {
		if (over) {
			void client.invalidateQueries({ queryKey: OVERVIEW_SETTINGS_KEY });
		}
	}, [over, client]);
	const analyze = (button: HTMLButtonElement) => {
		if (queueing) return;
		setFailed(null);
		setQueueing(true);
		analyzeBacklog()
			.then((left) => {
				const here = document.activeElement;
				// The button goes: the keyboard stays in the section.
				if (!left?.waiting && (here === button || here === document.body)) {
					props.toggle.current?.focus();
				}
				client.setQueryData(BACKLOG_KEY, left);
			})
			.catch((e: Error) => {
				setFailed(e.message);
				// Refused as it is off by now, say.
				void client.invalidateQueries({ queryKey: OVERVIEW_SETTINGS_KEY });
			})
			.finally(() => setQueueing(false));
	};
	return (
		<div
			data-testid="overview-backlog"
			aria-busy={counting || undefined}
			className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 sm:pl-13"
		>
			{waiting > 0 && !counting && (
				<button
					type="button"
					aria-disabled={queueing || undefined}
					onClick={(e) => analyze(e.currentTarget)}
					className={BUTTON}
				>
					{queueing ? (
						<SpinnerIcon size={16} />
					) : (
						<SparkleFillIcon size={16} aria-hidden className="text-agent-ink" />
					)}
					Analyze the {waiting} waiting
				</button>
			)}
			{queueing && (
				<span role="status" aria-label="Queueing" className="sr-only" />
			)}
			{counting && <Spinner label="Counting the PRs that wait" />}
			{failed && (
				<p role="alert" className="flex min-w-0 items-start gap-1.5 text-bad">
					<AlertIcon size={14} aria-hidden className="mt-0.5 shrink-0" />
					<span className="min-w-0 break-words">Not queued: {failed}</span>
				</p>
			)}
			{error !== null && (
				<p className="flex min-w-0 items-start gap-1.5 text-warn">
					<AlertIcon size={14} aria-hidden className="mt-0.5 shrink-0" />
					<span className="min-w-0 break-words">{error}</span>
				</p>
			)}
			{read.data?.waiting === 0 && !counting && error === null && (
				<p className="text-muted">None left from before</p>
			)}
		</div>
	);
}
