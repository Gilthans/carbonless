import { AlertIcon, FileIcon } from "@primer/octicons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
	OVERVIEW_PROMPT_MAX,
	type OverviewPrompt,
	type OverviewSettings,
} from "../../shared/triage";
import { ApiError } from "../api";
import { FiligreeLabel } from "../brand/Filigree";
import { SkeletonBar, Spinner } from "../Spinner";
import {
	OVERVIEW_SETTINGS_KEY,
	overviewSettingsQuery,
	saveOverviewSettings,
} from "../triage/overviewSettingsApi";
import { SECTION_HEADER } from "./parts";
import { SkillTextarea } from "./SkillTextarea";

/**
 * Global settings' "Overview" (CAR-604): the two prompts the triage
 * Overview sends the reviewer's agent, Analysis and Preparation. A prompt
 * saves when its box loses focus; Reset to default is off while it is the
 * default. A failed save keeps the reviewer's text on screen with Retry.
 * `/` at a prompt's start picks one of the agent's skills.
 */

const PROMPTS: Array<{
	promptKey: OverviewPrompt;
	name: string;
	testId: string;
}> = [
	{
		promptKey: "analysisPrompt",
		name: "Analysis prompt",
		testId: "overview-analysis",
	},
	{
		promptKey: "prepPrompt",
		name: "Preparation prompt",
		testId: "overview-prep",
	},
];

const TEXT_BUTTON =
	"inline-flex h-10 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent";

export function OverviewSection() {
	const read = useQuery(overviewSettingsQuery);
	const client = useQueryClient();
	// One write after the last, across both prompts: the last one wins.
	const chain = useRef<Promise<unknown>>(Promise.resolve());
	const write = (
		change: Partial<Record<OverviewPrompt, string | null>>,
	): Promise<OverviewSettings> => {
		const run = chain.current.then(() => saveOverviewSettings(change));
		chain.current = run.catch(() => {});
		return run.then((answer) => {
			client.setQueryData(OVERVIEW_SETTINGS_KEY, answer);
			return answer;
		});
	};
	const data = read.data;
	return (
		<section
			id="overview"
			aria-labelledby="settings-overview"
			aria-busy={read.isPending || undefined}
			data-testid="settings-overview"
			className="scroll-mt-4 rounded-lg border border-line bg-surface px-4 py-3"
		>
			<h2 id="settings-overview" className={SECTION_HEADER}>
				<FiligreeLabel label="Overview" />
			</h2>
			{data ? (
				<div className="space-y-4 text-sm">
					{PROMPTS.map((p) => (
						<PromptBox key={p.promptKey} {...p} settings={data} write={write} />
					))}
				</div>
			) : read.isError ? (
				<p
					role="alert"
					data-testid="overview-read-error"
					className="flex min-h-10 flex-wrap items-center gap-2 text-sm text-bad"
				>
					<AlertIcon size={14} aria-hidden className="shrink-0" />
					<span className="min-w-0">{read.error.message}</span>
					<button
						type="button"
						onClick={() => void read.refetch()}
						className={`${TEXT_BUTTON} border border-line-strong text-ink hover:bg-overlay`}
					>
						Retry
					</button>
				</p>
			) : (
				<div data-testid="overview-loading" className="space-y-2 py-1">
					<Spinner label="Loading the overview settings" className="min-h-10" />
					<SkeletonBar className="w-48 max-w-full" />
					<SkeletonBar className="h-16 w-full" />
					<SkeletonBar className="w-60 max-w-full" />
				</div>
			)}
		</section>
	);
}

function PromptBox(props: {
	promptKey: OverviewPrompt;
	name: string;
	testId: string;
	settings: OverviewSettings;
	write: (
		change: Partial<Record<OverviewPrompt, string | null>>,
	) => Promise<OverviewSettings>;
}) {
	const key = props.promptKey;
	const saved = props.settings[key];
	const own = props.settings.own[key];
	/** The reviewer's text while it differs from the saved one, or saves. */
	const [draft, setDraft] = useState<string | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const [saving, setSaving] = useState(0);
	const [failed, setFailed] = useState<{
		message: string;
		retry: () => void;
		/** crb refused: config.json doesn't read (left as written). */
		unreadable: boolean;
	} | null>(null);
	const seq = useRef(0);
	const text = draft ?? saved;

	const send = (value: string | null, shown: string | null) => {
		const mine = ++seq.current;
		setFailed(null);
		setSaving((n) => n + 1);
		props
			.write({ [key]: value })
			.then(() => {
				if (mine === seq.current) setDraft(null);
			})
			.catch((error: Error) => {
				if (mine !== seq.current) return;
				setDraft(shown ?? saved);
				setFailed({
					message: error.message,
					retry: () => send(value, shown),
					unreadable: error instanceof ApiError && error.status === 409,
				});
			})
			.finally(() => setSaving((n) => n - 1));
	};
	const commit = () => {
		if (draft === null) return;
		const t = draft.trim();
		if ([...t].length > OVERVIEW_PROMPT_MAX) {
			setNote(`Too long: ${OVERVIEW_PROMPT_MAX} characters at most`);
			return;
		}
		if (t === saved) {
			setDraft(null);
			return;
		}
		// Blank goes back to the default.
		send(t || null, draft);
	};
	const reset = () => {
		setNote(null);
		setDraft(null);
		send(null, null);
	};
	const id = `${props.testId}-name`;
	return (
		<section
			data-testid={props.testId}
			aria-labelledby={id}
			aria-busy={saving > 0 || undefined}
		>
			<div className="flex min-h-10 flex-wrap items-center gap-2">
				<h3 id={id} className="font-semibold text-ink">
					{props.name}
				</h3>
				{/* A kept slot: the spinner moves nothing. */}
				<span className="flex w-4 shrink-0 items-center">
					{saving > 0 && <Spinner label={`Saving ${props.name}`} size={14} />}
				</span>
				<button
					type="button"
					data-testid={`${props.testId}-reset`}
					aria-label={`Reset ${props.name} to default`}
					disabled={!own}
					onClick={reset}
					className={`${TEXT_BUTTON} ml-auto text-link hover:bg-overlay disabled:text-faint disabled:opacity-50 disabled:hover:bg-transparent`}
				>
					Reset to default
				</button>
			</div>
			{failed && (
				<p
					role="alert"
					data-testid={
						failed.unreadable ? "overview-config-error" : "overview-save-error"
					}
					className="flex min-h-10 flex-wrap items-center gap-2 text-bad"
				>
					{failed.unreadable ? (
						<FileIcon size={14} aria-hidden className="shrink-0" />
					) : (
						<AlertIcon size={14} aria-hidden className="shrink-0" />
					)}
					<span className="min-w-0">
						{failed.unreadable
							? `Not saved: ${failed.message}. Fix it, then Retry`
							: `Not saved: ${failed.message}`}
					</span>
					<button
						type="button"
						onClick={failed.retry}
						className={`${TEXT_BUTTON} border border-line-strong text-ink hover:bg-overlay`}
					>
						Retry
					</button>
				</p>
			)}
			<SkillTextarea
				value={text}
				onChange={(t) => {
					setDraft(t);
					setNote(null);
				}}
				label={props.name}
				testId={`${props.testId}-box`}
				rows={3}
				onBlur={commit}
				invalid={note !== null}
			/>
			{note && (
				<p
					role="alert"
					data-testid={`${props.testId}-note`}
					className="px-1 pt-0.5 text-xs text-bad"
				>
					{note}
				</p>
			)}
		</section>
	);
}
