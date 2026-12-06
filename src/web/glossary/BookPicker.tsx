/**
 * Picking one of the reviewer's books (CAR-377): for the list's "+ Add
 * book" and an entry's "+ Book". A popover on desktop, a bottom sheet on a
 * phone (PickerShell, shared with ReviewPicker). Newest used first, a
 * search field past 8 books, and "New book…" last. Skeleton rows while the
 * books load, never "No books" before the answer (principle 8). Its title
 * is filigreed (CAR-390) and it paints over the canvas (CAR-400).
 */
import { AlertIcon, BookIcon, PlusIcon } from "@primer/octicons-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { BOOK_LIMITS, type BookRef, type MyBook } from "../../shared/glossary";
import { FiligreeLabel, SMALL_FLOURISH } from "../brand/Filigree";
import { Sheet } from "../home/RowActions";
import { RelativeTime } from "../RelativeTime";
import { Spinner } from "../Spinner";
import { NOT_PHONE, useMedia } from "../useMedia";
import { THIS_REVIEW, useMyBooks } from "./api";
import {
	Counted,
	FIELD,
	PRIMARY,
	SkeletonRows,
	WriteFailed,
} from "./panes/parts";

/** Past this many choices a picker shows a search field. */
export const PICKER_SEARCH_AT = 8;

/**
 * A picker's frame: a popover under its trigger (the caller's `relative`
 * wrapper) on desktop, closing on Escape and a press outside; a bottom
 * sheet on a phone.
 */
export function PickerShell(props: {
	title: string;
	onClose: () => void;
	children: ReactNode;
	testId?: string;
}) {
	const phone = !useMedia(NOT_PHONE);
	const box = useRef<HTMLDivElement>(null);
	const titleId = useId();
	const { onClose } = props;
	useEffect(() => {
		if (phone) return;
		const outside = (e: Event) => {
			const at = e.target as Element | null;
			if (box.current?.contains(at)) return;
			// Its own trigger toggles it (closing it there would reopen it).
			if (at?.closest?.('[aria-haspopup="dialog"][aria-expanded="true"]'))
				return;
			onClose();
		};
		const key = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				// The picker only: the panel under it stays open.
				e.stopPropagation();
				onClose();
			}
		};
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("keydown", key, true);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("keydown", key, true);
		};
	}, [phone, onClose]);
	if (phone) {
		return (
			<Sheet open title={props.title} onClose={onClose}>
				<div data-testid={props.testId} data-mode="sheet" className="space-y-1">
					{props.children}
				</div>
			</Sheet>
		);
	}
	return (
		<div
			ref={box}
			role="dialog"
			aria-labelledby={titleId}
			data-testid={props.testId}
			data-mode="popover"
			className="absolute top-full left-0 z-40 mt-1 max-h-[min(60vh,24rem)] w-72 max-w-[calc(100vw-2rem)] space-y-1 overflow-y-auto rounded-lg border border-edge bg-overlay p-1.5 text-ink shadow-float"
		>
			{/* Filigreed like a dialog's groups (CAR-390); the sheet's title is too. */}
			<h3
				id={titleId}
				className="px-1 pt-1 pb-0.5 text-xs font-semibold tracking-[0.12em] text-label uppercase"
			>
				<FiligreeLabel label={props.title} size={SMALL_FLOURISH} truncate />
			</h3>
			{props.children}
		</div>
	);
}

export const PICK_ROW =
	"flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 text-left text-sm text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint";

/** A picker's search field. */
export function PickerSearch(props: {
	label: string;
	value: string;
	onChange: (v: string) => void;
}) {
	return (
		<input
			type="search"
			aria-label={props.label}
			placeholder={props.label}
			value={props.value}
			onChange={(e) => props.onChange(e.target.value)}
			// The picker may sit inside the Add and Edit panes' forms: Enter
			// here never submits them.
			onKeyDown={(e) => {
				if (e.key === "Enter") e.preventDefault();
			}}
			className={`${FIELD} h-10`}
		/>
	);
}

/** A book name compared for uniqueness: trimmed, case and spacing ignored. */
const bookKey = (name: string): string =>
	name.trim().replace(/\s+/g, " ").toLocaleLowerCase();

/** Why `name` can't name a new book among `books`, or null. */
export function bookNameProblem(
	name: string,
	books: readonly { id: string; name: string }[],
	self?: string,
): string | null {
	const n = name.trim();
	if (n.length === 0) return null;
	if (n.length > BOOK_LIMITS.name)
		return `name is ${n.length} characters; the limit is ${BOOK_LIMITS.name}`;
	// This review's own names (the server refuses them too).
	if (["this review", "review"].includes(bookKey(n)))
		return `${n} is This review's name`;
	const taken = books.find(
		(b) => b.id !== self && bookKey(b.name) === bookKey(n),
	);
	return taken ? `Taken by ${taken.name}` : null;
}

export function BookPicker(props: {
	title: string;
	/** Books not offered (already used, already holding the entry). */
	exclude: ReadonlySet<string>;
	/** This review offered first (the entry is in books: back, out of all of them). */
	thisReview?: boolean;
	onPick: (book: BookRef) => void;
	/** "New book…": its name; the caller creates it. */
	onCreate: (name: string) => void;
	onClose: () => void;
	/** A pick or create under way. */
	busy?: boolean;
	error?: unknown;
}) {
	const q = useMyBooks();
	const [query, setQuery] = useState("");
	const [naming, setNaming] = useState(false);
	const offered = q.data?.filter((b) => !props.exclude.has(b.id));
	const wanted = bookKey(query);
	const shown = offered?.filter((b) => bookKey(b.name).includes(wanted));
	return (
		<PickerShell
			title={props.title}
			onClose={props.onClose}
			testId="book-picker"
		>
			{offered && offered.length > PICKER_SEARCH_AT && (
				<PickerSearch label="Find a book" value={query} onChange={setQuery} />
			)}
			{q.isPending ? (
				<SkeletonRows label="Loading your books" rows={2} />
			) : q.isError ? (
				<p
					role="alert"
					data-testid="book-picker-failed"
					className="flex flex-wrap items-center gap-2 px-2.5 text-sm text-bad"
				>
					<AlertIcon size={14} aria-hidden />
					Couldn't read your books
					{q.isFetching ? (
						<span className="flex h-10 w-16 items-center justify-center">
							<Spinner label="Reading your books" />
						</span>
					) : (
						<button
							type="button"
							onClick={() => void q.refetch()}
							className="flex h-10 w-16 items-center justify-center rounded-md font-medium text-link hover:bg-pressed focus-visible:outline-2 focus-visible:outline-accent"
						>
							Retry
						</button>
					)}
				</p>
			) : (
				<ul aria-label="Your books" className="space-y-0.5">
					{props.thisReview && !wanted && (
						<li>
							<button
								type="button"
								data-testid="book-pick"
								data-book={THIS_REVIEW.id}
								disabled={props.busy}
								onClick={() => props.onPick(THIS_REVIEW)}
								className={`${PICK_ROW} w-full`}
							>
								<span className="min-w-0 flex-1 truncate">
									{THIS_REVIEW.name}
								</span>
							</button>
						</li>
					)}
					{shown?.map((book) => (
						<li key={book.id} className="flex items-center gap-1">
							<button
								type="button"
								data-testid="book-pick"
								data-book={book.id}
								disabled={props.busy}
								onClick={() => props.onPick(book)}
								className={PICK_ROW}
							>
								<BookIcon
									size={14}
									aria-hidden
									className="shrink-0 text-muted"
								/>
								<span className="min-w-0 flex-1 truncate">{book.name}</span>
								<span className="shrink-0 text-xs text-muted tabular-nums">
									{book.count}
								</span>
							</button>
							{book.lastUsed !== null && (
								<RelativeTime
									iso={new Date(book.lastUsed).toISOString()}
									className="shrink-0 pr-2 text-xs text-muted"
								/>
							)}
						</li>
					))}
				</ul>
			)}
			{naming ? (
				<NewBook
					books={q.data ?? []}
					busy={props.busy}
					onCreate={props.onCreate}
				/>
			) : (
				<button
					type="button"
					data-testid="book-new"
					onClick={() => setNaming(true)}
					className={`${PICK_ROW} w-full text-link`}
				>
					<PlusIcon size={14} aria-hidden />
					New book…
				</button>
			)}
			<WriteFailed error={props.error} />
		</PickerShell>
	);
}

function NewBook(props: {
	books: readonly MyBook[];
	busy?: boolean;
	onCreate: (name: string) => void;
}) {
	const id = useId();
	const [name, setName] = useState("");
	const full = props.books.length >= BOOK_LIMITS.books;
	const problem = full
		? `${BOOK_LIMITS.books} books at most`
		: bookNameProblem(name, props.books);
	const ok = name.trim().length > 0 && problem === null && !props.busy;
	const submit = () => {
		if (ok) props.onCreate(name.trim());
	};
	// Not a <form>: the picker may sit inside the Add and Edit panes' forms.
	return (
		<div data-testid="book-new-form" className="space-y-2 px-1 pt-1">
			<Counted
				label="Book name"
				htmlFor={`${id}-name`}
				length={name.trim().length}
				limit={BOOK_LIMITS.name}
			>
				<input
					id={`${id}-name`}
					value={name}
					// biome-ignore lint/a11y/noAutofocus: "New book…" was pressed to type this.
					autoFocus
					onChange={(e) => setName(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							submit();
						}
					}}
					aria-invalid={problem !== null || undefined}
					className={`${FIELD} h-10`}
				/>
			</Counted>
			{problem && (
				<p data-testid="book-name-problem" className="text-sm text-bad">
					{problem}
				</p>
			)}
			<div className="flex justify-end">
				<button
					type="button"
					disabled={!ok}
					onClick={submit}
					className={PRIMARY}
				>
					Create
				</button>
			</div>
		</div>
	);
}
