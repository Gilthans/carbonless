import { AlertIcon, FileIcon } from "@primer/octicons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import {
	DEFAULT_OVERVIEW_PROMPTS,
	OVERVIEW_PROMPT_MAX,
	type OverviewPrompt,
	type OverviewSettings,
} from "../../shared/triage";
import { ApiError } from "../api";
import { FiligreeLabel } from "../brand/Filigree";
import { SkeletonBar, Spinner } from "../Spinner";
import {
	OVERVIEW_SETTINGS_KEY,
	type OverviewChange,
	overviewSettingsQuery,
	saveOverviewSettings,
} from "../triage/overviewSettingsApi";
import { AutoAnalysis } from "./AutoAnalysis";
import {
	TEXT_BUTTON,
	UndoButton,
	useConfirmWindow,
	useUndoWindow,
} from "./confirmUndo";
import { SECTION_HEADER } from "./parts";
import { SkillTextarea } from "./SkillTextarea";

/**
 * Global settings' "Overview" (CAR-604): the automatic analysis
 * (AutoAnalysis.tsx), and the two prompts the triage Overview sends the
 * reviewer's agent, Triage and Preparation. A prompt saves when its box
 * loses focus. Reset to default asks first ("Reset?"), then offers Undo for
 * a few seconds (as One-tap questions does), or until they type, and is off
 * while the prompt is the default. Text typed while a save is out stays in
 * the box. A failed save keeps the reviewer's text on screen with Retry.
 * `/` at a prompt's start picks one of the agent's skills.
 */

const PROMPTS: Array<{
	promptKey: OverviewPrompt;
	name: string;
	testId: string;
}> = [
	{
		promptKey: "analysisPrompt",
		name: "Triage prompt",
		testId: "overview-analysis",
	},
	{
		promptKey: "prepPrompt",
		name: "Preparation prompt",
		testId: "overview-prep",
	},
];

export function OverviewSection() {
	const read = useQuery(overviewSettingsQuery);
	const client = useQueryClient();
	// One write after the last, across the section: the last one wins.
	const chain = useRef<Promise<unknown>>(Promise.resolve());
	const write = (change: OverviewChange): Promise<OverviewSettings> => {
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
					<AutoAnalysis settings={data} write={write} />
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
	write: (change: OverviewChange) => Promise<OverviewSettings>;
}) {
	const key = props.promptKey;
	const saved = props.settings[key];
	const own = props.settings.own[key];
	const defaultText = DEFAULT_OVERVIEW_PROMPTS[key];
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
	/** Reset waits for its second press. */
	const [confirming, setConfirming] = useState(false);
	/** What Undo puts back after a reset: the text the box held. */
	const [undo, setUndo] = useState<{ before: string } | null>(null);
	const seq = useRef(0);
	const text = draft ?? saved;
	useConfirmWindow(confirming, () => setConfirming(false));
	const root = useRef<HTMLElement>(null);
	/** Where the keyboard's focus goes as the buttons swap places: only when it was here, or fell to the body. */
	const focusNext = useRef<"undo" | "reset" | null>(null);
	const planFocus = (to: "undo" | "reset") => {
		const a = document.activeElement;
		if (!a || a === document.body || root.current?.contains(a)) {
			focusNext.current = to;
		}
	};
	useUndoWindow(undo, () => {
		if (document.activeElement?.matches(`[data-testid=${props.testId}-undo]`)) {
			planFocus("reset");
		}
		setUndo(null);
	});
	useLayoutEffect(() => {
		const to = focusNext.current;
		if (!to) return;
		focusNext.current = null;
		const button = root.current?.querySelector<HTMLButtonElement>(
			`[data-testid=${props.testId}-${to}]`,
		);
		// Reset is off at the default: the prompt's name takes it.
		if (button && !button.disabled) button.focus();
		else root.current?.querySelector<HTMLElement>("h3")?.focus();
	});

	/**
	 * Sends `value` (`null`: the default) for the box that showed `shown`.
	 * The box gives way to the saved text only if it still shows `shown`
	 * when the answer comes: text typed meanwhile stays. A failure puts
	 * `back` in the box, again only if it still shows `shown`.
	 */
	const send = (value: string | null, shown: string, back: string) => {
		const mine = ++seq.current;
		setFailed(null);
		setSaving((n) => n + 1);
		props
			.write({ [key]: value })
			.then(() => setDraft((d) => (d === shown ? null : d)))
			.catch((error: Error) => {
				setDraft((d) => (d === shown ? back : d));
				if (mine !== seq.current) return;
				setFailed({
					message: error.message,
					retry: () => {
						setDraft(shown);
						send(value, shown, back);
					},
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
		send(t || null, draft, draft);
	};
	const doReset = () => {
		const before = draft ?? saved;
		planFocus("undo");
		setConfirming(false);
		setNote(null);
		setUndo({ before });
		setDraft(defaultText);
		send(null, defaultText, before);
	};
	const doUndo = () => {
		if (!undo) return;
		const { before } = undo;
		planFocus("reset");
		setUndo(null);
		setDraft(before);
		send(before.trim() || null, before, before);
	};
	// Off while the box is the default and nothing of the reviewer's waits.
	const resetOff = !own && (draft === null || draft.trim() === defaultText);
	const id = `${props.testId}-name`;
	return (
		<section
			ref={root}
			data-testid={props.testId}
			aria-labelledby={id}
			aria-busy={saving > 0 || undefined}
		>
			<div className="flex min-h-10 flex-wrap items-center gap-2">
				<h3
					id={id}
					tabIndex={-1}
					className="font-semibold text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					{props.name}
				</h3>
				{/* A kept slot: the spinner moves nothing. */}
				<span className="flex w-4 shrink-0 items-center">
					{saving > 0 && <Spinner label={`Saving ${props.name}`} size={14} />}
				</span>
				{/* One slot as wide as "Reset to default": Reset, Reset? and Undo take its place and move nothing. */}
				<span className="ml-auto grid justify-items-end">
					<span
						aria-hidden
						className={`${TEXT_BUTTON} invisible col-start-1 row-start-1`}
					>
						Reset to default
					</span>
					<span className="col-start-1 row-start-1">
						{undo ? (
							<UndoButton
								onUndo={doUndo}
								what={`Reset ${props.name}`}
								testId={`${props.testId}-undo`}
							/>
						) : (
							<button
								type="button"
								data-testid={`${props.testId}-reset`}
								data-confirm={confirming || undefined}
								aria-label={`Reset ${props.name} to default${confirming ? "?" : ""}`}
								disabled={resetOff}
								onClick={() => (confirming ? doReset() : setConfirming(true))}
								className={`${TEXT_BUTTON} ${
									confirming
										? "bg-bad/15 text-bad hover:bg-bad/25"
										: "text-link hover:bg-overlay disabled:text-faint disabled:opacity-50 disabled:hover:bg-transparent"
								}`}
							>
								{confirming ? "Reset?" : "Reset to default"}
							</button>
						)}
					</span>
				</span>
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
					// It would throw what they type away.
					setUndo(null);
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
