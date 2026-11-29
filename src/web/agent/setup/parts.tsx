import {
	ChevronDownIcon,
	ChevronRightIcon,
	InfoIcon,
	TerminalIcon,
} from "@primer/octicons-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { type Copied, CopyMark, copyInto, copyWord } from "../../CopyMark";
import { Tooltip } from "../../Tooltip";

/** A plain bordered button (≥40px). */
export const BUTTON =
	"flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-md border border-line-strong px-3 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint disabled:hover:bg-transparent";

export const FIELD =
	"block h-10 w-full min-w-0 rounded-md border border-line-strong bg-code px-3 font-mono text-xs text-code-ink read-only:text-ink-soft focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent";

/** A small uppercase section heading (the connected view's Status, Activity). */
export const SECTION =
	"text-xs font-semibold tracking-[0.1em] text-faint uppercase";

/** A harness choice: raised, the agent edge when picked. */
export const PICK =
	"flex min-h-10 min-w-0 cursor-pointer items-center gap-2 rounded-md border bg-raised px-3 text-sm focus-visible:outline-2 focus-visible:outline-accent has-focus-visible:outline-2 has-focus-visible:outline-accent";
export const PICKED =
	"border-agent-edge text-ink shadow-[inset_0_0_0_1px_var(--color-agent-edge)]";
export const UNPICKED = "border-line text-ink-soft hover:text-ink";

/**
 * An agent's stderr as plain text (never HTML): monospace, wrapping, and
 * scrolling inside its own box (Check's refusal, a crash's status).
 */
export const STDERR_BOX =
	"max-h-40 min-w-0 overflow-auto rounded-md border border-line bg-code px-3 py-2 font-mono text-xs break-words whitespace-pre-wrap text-code-ink";

/** A crashed agent's stderr under its error: collapsed until opened (CAR-143). */
export function StderrDetails(props: { text: string }) {
	return (
		<details
			data-testid="agent-stderr"
			aria-label="stderr"
			className="group/err min-w-0"
		>
			<summary className="flex min-h-10 w-fit cursor-pointer list-none items-center gap-1.5 rounded-md px-1 text-xs text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
				<ChevronRightIcon
					size={14}
					aria-hidden
					className="transition-transform group-open/err:rotate-90"
				/>
				<TerminalIcon size={14} aria-hidden />
				stderr
			</summary>
			<pre data-testid="agent-stderr-text" className={STDERR_BOX}>
				{props.text}
			</pre>
		</details>
	);
}

/** A labelled field: its label above it. */
export function Field(props: { label: string; children: ReactNode }) {
	return (
		<div className="grid min-w-0 gap-1">
			<span className="text-sm text-muted">{props.label}</span>
			{props.children}
		</div>
	);
}

/**
 * A numbered step: the number in a circle and its title (an h3), then its
 * body. A `done` step (a one-time setup already behind this machine)
 * starts folded and muted: its header alone, with `summary` after the
 * title, a button that opens it (and folds it again). Opening it never
 * undoes `done`.
 */
export function Step(props: {
	n: number;
	title: string;
	children: ReactNode;
	done?: boolean;
	summary?: string;
}) {
	const [opened, setOpened] = useState(false);
	const bodyId = useId();
	const number = (
		<span
			aria-hidden
			className={`flex size-[22px] shrink-0 items-center justify-center rounded-full bg-overlay text-xs font-bold ${
				props.done ? "text-muted" : "text-agent-ink"
			}`}
		>
			{props.n}
		</span>
	);
	if (!props.done) {
		return (
			<section className="flex min-w-0 flex-col gap-2.5">
				<div className="flex items-center gap-2.5">
					{number}
					<h3 className="text-sm font-semibold text-ink">{props.title}</h3>
				</div>
				{props.children}
			</section>
		);
	}
	return (
		<section
			data-folded={!opened || undefined}
			className="flex min-w-0 flex-col gap-2.5"
		>
			<h3 className="m-0 min-w-0">
				<button
					type="button"
					aria-label={
						props.summary ? `${props.title} · ${props.summary}` : props.title
					}
					aria-expanded={opened}
					aria-controls={bodyId}
					onClick={() => setOpened((o) => !o)}
					className="-mx-1.5 flex min-h-10 w-[calc(100%+0.75rem)] min-w-0 items-center gap-2.5 rounded-md px-1.5 text-left text-sm font-semibold text-muted hover:bg-overlay hover:text-ink-soft focus-visible:outline-2 focus-visible:outline-accent"
				>
					{number}
					<span className="min-w-0 truncate">
						{props.title}
						{props.summary && (
							<span className="font-normal">{` · ${props.summary}`}</span>
						)}
					</span>
					<ChevronDownIcon
						size={16}
						aria-hidden
						className={`ml-auto shrink-0 transition-transform motion-reduce:transition-none ${
							opened ? "rotate-180" : ""
						}`}
					/>
				</button>
			</h3>
			{opened && (
				<div id={bodyId} className="flex min-w-0 flex-col gap-2.5">
					{props.children}
				</div>
			)}
		</section>
	);
}

/** What a session that's already running does to pick up a line just added. */
export const RELOAD_HINT = "Session already running? /reload-plugins";

/**
 * One line to copy: read-only, selected on focus, with an icon Copy button
 * and, with `hint`, an info icon whose tooltip (and name) is the hint.
 * A new `value` starts the Copy over.
 */
export function CopyRow(props: {
	label: string;
	value: string;
	testId: string;
	hint?: string;
}) {
	const [copied, setCopied] = useState<{ value: string; c: Copied } | null>(
		null,
	);
	const shown = copied?.value === props.value ? copied.c : null;
	const field = useRef<HTMLInputElement>(null);
	return (
		<div className="flex min-w-0 gap-1.5">
			<input
				ref={field}
				readOnly
				aria-label={props.label}
				data-testid={props.testId}
				value={props.value}
				onFocus={(e) => e.currentTarget.select()}
				className={FIELD}
			/>
			<Tooltip content={copyWord(shown)} describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-label={`Copy ${props.label.toLowerCase()}`}
						onClick={() => {
							const value = props.value;
							void copyInto(value, field.current, (c) =>
								setCopied({ value, c }),
							);
						}}
						className={`${BUTTON} w-10 px-0`}
					>
						<CopyMark copied={shown} />
					</button>
				)}
			</Tooltip>
			{props.hint && (
				<Tooltip content={props.hint} describe={false}>
					{(trigger) => (
						<span
							{...trigger}
							role="img"
							aria-label={props.hint}
							data-testid={`${props.testId}-hint`}
							// Focusable so keyboard and touch users get the tip.
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
							tabIndex={0}
							className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted focus-visible:outline-2 focus-visible:outline-accent"
						>
							<InfoIcon size={16} aria-hidden />
						</span>
					)}
				</Tooltip>
			)}
		</div>
	);
}

/** The modal's footer: its buttons on one row, under a line. */
export function Footer(props: { children: ReactNode }) {
	return (
		<div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-4 py-2.5 sm:px-5">
			{props.children}
		</div>
	);
}

/** The footer's Close. */
export function CloseButton(props: { onClose(): void }) {
	return (
		<button
			type="button"
			onClick={props.onClose}
			className={`${BUTTON} ml-auto`}
		>
			Close
		</button>
	);
}

/** A failure's message, in red, read out when it appears. */
export function ErrorLine(props: { children: ReactNode; testId?: string }) {
	return (
		<p
			role="alert"
			data-testid={props.testId}
			className="min-w-0 text-sm break-words text-bad"
		>
			{props.children}
		</p>
	);
}
