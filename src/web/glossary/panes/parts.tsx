/** Pieces the glossary panel's panes share (CAR-335). */
import { AlertIcon, BookIcon } from "@primer/octicons-react";
import type { ReactNode } from "react";
import type { GlossaryEntry, HiddenEntry } from "../../../shared/glossary";
import { ApiError } from "../../api";
import { SkeletonBar, Spinner } from "../../Spinner";
import { Tooltip } from "../../Tooltip";
import { otherBooks, useGlossary } from "../api";
import { GlossaryLine } from "../GlossaryText";

export const ICON_BUTTON =
	"flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint disabled:hover:bg-transparent";

export const FIELD =
	"block w-full min-w-0 rounded-md border border-line-strong bg-raised px-3 py-2 text-sm text-ink placeholder:text-faint focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent aria-invalid:border-bad";

export const PRIMARY =
	"flex h-10 shrink-0 items-center justify-center rounded-md bg-accent px-4 text-sm font-semibold text-canvas hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:bg-overlay disabled:text-faint disabled:hover:brightness-100";

export const SECONDARY =
	"flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-md border border-line-strong px-3 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint";

/** Skeleton rows while the glossary loads (principle 8): never an empty list. */
export function SkeletonRows(props: { label: string; rows?: number }) {
	return (
		<div
			role="status"
			aria-busy="true"
			aria-label={props.label}
			data-testid="glossary-loading"
			className="divide-y divide-line"
		>
			{Array.from({ length: props.rows ?? 3 }, (_, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholders.
				<div key={i} className="space-y-2 py-3">
					<SkeletonBar className={i % 2 ? "w-24" : "w-32"} />
					<SkeletonBar className={i % 2 ? "w-3/5" : "w-4/5"} />
				</div>
			))}
		</div>
	);
}

/**
 * A failed read, apart from loading and empty: why, and Retry; while the
 * Retry reads, a spinner in its place (principle 8).
 */
export function ReadFailed() {
	const { refetch, isFetching } = useGlossary();
	return (
		<p
			role="alert"
			data-testid="glossary-failed"
			aria-busy={isFetching || undefined}
			className="flex flex-wrap items-center gap-2 text-sm text-bad"
		>
			<AlertIcon size={14} aria-hidden />
			Couldn't read the glossary
			{isFetching ? (
				<span className="flex h-10 w-16 items-center justify-center">
					<Spinner label="Reading the glossary" />
				</span>
			) : (
				<button
					type="button"
					onClick={refetch}
					className="flex h-10 w-16 items-center justify-center rounded-md font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					Retry
				</button>
			)}
		</p>
	);
}

/** A definition's first line in a row: plain text, its Markdown marks gone (one line, truncated by its row). */
export function FirstLine(props: { text: string }) {
	return <GlossaryLine text={props.text} />;
}

/** A refused or failed write: the server's reason (it names the limit). */
export function WriteFailed(props: { error: unknown }) {
	if (!props.error) return null;
	const message =
		props.error instanceof ApiError ? props.error.message : "Couldn't save";
	return (
		<p
			role="alert"
			data-testid="glossary-write-error"
			className="flex items-start gap-1.5 text-sm text-bad"
		>
			<AlertIcon size={14} aria-hidden className="mt-0.5 shrink-0" />
			{message}
		</p>
	);
}

/** A field's label with its count against the limit (red over it). */
export function Counted(props: {
	label: string;
	htmlFor: string;
	length: number;
	limit: number;
	children: ReactNode;
}) {
	const over = props.length > props.limit;
	return (
		<div className="space-y-1">
			<div className="flex items-baseline justify-between gap-2 text-xs">
				<label htmlFor={props.htmlFor} className="text-muted">
					{props.label}
				</label>
				<span
					data-testid={`${props.htmlFor}-count`}
					className={`tabular-nums ${over ? "font-semibold text-bad" : "text-faint"}`}
				>
					{props.length}/{props.limit}
				</span>
			</div>
			{props.children}
		</div>
	);
}

/** A section heading inside a pane. */
export function Heading(props: { icon: ReactNode; children: ReactNode }) {
	return (
		<h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wider text-label uppercase">
			{props.icon}
			{props.children}
		</h3>
	);
}

/**
 * A row's books (CAR-377): a small chip per book other than This review
 * (and other than `except`, the book the list is filtered to).
 */
export function BookChips(props: {
	entry: GlossaryEntry;
	except?: string | null;
}) {
	const books = otherBooks(props.entry).filter((b) => b.id !== props.except);
	if (books.length === 0) return null;
	return (
		<span className="flex min-w-0 shrink items-center gap-1">
			{books.map((b) => (
				<span
					key={b.id}
					data-testid="glossary-row-book"
					data-book={b.id}
					className="flex min-w-0 items-center gap-0.5 rounded-full bg-overlay px-1.5 text-[11px] text-muted"
				>
					<BookIcon size={10} aria-hidden className="shrink-0" />
					<span className="min-w-0 truncate">{b.name}</span>
				</span>
			))}
		</span>
	);
}

/**
 * A name defined more than once in the review (a clash): how many
 * definitions, the books of the hidden ones on hover.
 */
export function ClashCount(props: {
	entry: GlossaryEntry;
	hidden: readonly HiddenEntry[] | undefined;
}) {
	const behind = props.hidden?.filter((h) => h.behind === props.entry.id);
	if (!behind || behind.length === 0) return null;
	const where = behind
		.map((h) => h.books.map((b) => b.name).join(" · "))
		.join(", ");
	const label = `Also in ${where}`;
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={label}
					data-testid="glossary-clash"
					tabIndex={-1}
					className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full border border-warn px-1 text-[10px] font-semibold text-warn tabular-nums"
				>
					{behind.length + 1}
				</span>
			)}
		</Tooltip>
	);
}
