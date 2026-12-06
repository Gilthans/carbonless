/**
 * An entry's Books row (CAR-377): a chip per book it's in, × to take it
 * out of one, "+ Book" to put it in another (the book picker). An entry is
 * in This review or in books, never both: putting a This review entry in a
 * book moves it; out of its last book, it's back in This review.
 * EntryBooks writes at once (the entry and edit panes); DraftBooks keeps
 * the choice until Add (the add pane).
 */
import { BookIcon, PlusIcon, XIcon } from "@primer/octicons-react";
import { useState } from "react";
import type { BookRef, GlossaryEntry } from "../../../shared/glossary";
import { Flourish, SMALL_FLOURISH } from "../../brand/Filigree";
import { Tooltip } from "../../Tooltip";
import {
	REVIEW_BOOK,
	THIS_REVIEW,
	useCreateBook,
	useFileEntry,
	useUnfileEntry,
} from "../api";
import { BookPicker } from "../BookPicker";
import { WriteFailed } from "./parts";

/** One book's chip, with its × when it can be taken out. */
function BookChip(props: {
	book: BookRef;
	onRemove?: () => void;
	disabled?: boolean;
}) {
	const { book } = props;
	return (
		<li
			data-testid="glossary-book-chip"
			data-book={book.id}
			className={`flex min-h-10 max-w-full items-center rounded-full border border-line-strong text-xs text-ink-soft ${props.onRemove ? "pl-3" : "px-3"}`}
		>
			{book.id !== REVIEW_BOOK && (
				<BookIcon size={12} aria-hidden className="mr-1 shrink-0 text-muted" />
			)}
			<span className="min-w-0 truncate">{book.name}</span>
			{props.onRemove && (
				<Tooltip content={`Take out of ${book.name}`} describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label={`Take out of ${book.name}`}
							disabled={props.disabled}
							onClick={props.onRemove}
							className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint"
						>
							<XIcon size={12} aria-hidden />
						</button>
					)}
				</Tooltip>
			)}
		</li>
	);
}

/** "+ Book": opens the picker under it. */
function AddBookButton(props: { onClick: () => void; open: boolean }) {
	return (
		<button
			type="button"
			aria-haspopup="dialog"
			aria-expanded={props.open}
			data-testid="glossary-book-add"
			onClick={props.onClick}
			className="flex h-10 items-center gap-1 rounded-full border border-dashed border-line-strong px-3 text-xs text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
		>
			<PlusIcon size={12} aria-hidden />
			Book
		</button>
	);
}

function Row(props: { children: React.ReactNode }) {
	return (
		<section aria-label="Books" className="space-y-1.5">
			{/* Between flourishes like Home's section labels (CAR-390). */}
			<h3 className="flex items-center gap-2 text-xs text-muted">
				<Flourish mirror size={SMALL_FLOURISH} />
				<span className="whitespace-nowrap">Books</span>
				<Flourish size={SMALL_FLOURISH} />
			</h3>
			<div className="relative">
				<ul
					data-testid="glossary-books"
					className="flex flex-wrap items-center gap-1.5"
				>
					{props.children}
				</ul>
			</div>
		</section>
	);
}

/** The entry's books, each change written at once. */
export function EntryBooks(props: { entry: GlossaryEntry }) {
	const { entry } = props;
	const file = useFileEntry();
	const unfile = useUnfileEntry();
	const create = useCreateBook();
	const [picking, setPicking] = useState(false);
	const busy = file.isPending || unfile.isPending || create.isPending;
	const put = (book: string) =>
		file.mutate({ id: entry.id, book }, { onSuccess: () => setPicking(false) });
	return (
		<>
			<Row>
				{entry.books.map((book) => (
					<BookChip
						key={book.id}
						book={book}
						disabled={busy}
						onRemove={
							book.id === REVIEW_BOOK
								? undefined
								: () => {
										file.reset();
										unfile.mutate({ id: entry.id, book: book.id });
									}
						}
					/>
				))}
				<li>
					<AddBookButton
						open={picking}
						onClick={() => {
							// A fresh open shows no old failure.
							file.reset();
							unfile.reset();
							create.reset();
							setPicking((p) => !p);
						}}
					/>
				</li>
				{picking && (
					<li className="contents">
						<BookPicker
							title="Put in a book"
							exclude={new Set(entry.books.map((b) => b.id))}
							// Back to This review: out of every book.
							thisReview={!entry.books.some((b) => b.id === REVIEW_BOOK)}
							busy={busy}
							error={file.error ?? create.error}
							onClose={() => setPicking(false)}
							onPick={(book) => put(book.id)}
							onCreate={(name) =>
								create.mutate(
									{ name, use: true },
									{ onSuccess: (book) => put(book.id) },
								)
							}
						/>
					</li>
				)}
			</Row>
			<WriteFailed error={picking ? null : (unfile.error ?? file.error)} />
		</>
	);
}

/** The books a new entry goes into: This review, or the books picked. */
export function DraftBooks(props: {
	books: readonly BookRef[];
	onChange: (books: BookRef[]) => void;
}) {
	const { books, onChange } = props;
	const create = useCreateBook();
	const [picking, setPicking] = useState(false);
	const add = (book: BookRef) => {
		if (book.id === REVIEW_BOOK) {
			onChange([THIS_REVIEW]);
			setPicking(false);
			return;
		}
		const rest = books.filter((b) => b.id !== REVIEW_BOOK);
		onChange([...rest, { id: book.id, name: book.name }]);
		setPicking(false);
	};
	const remove = (id: string) => {
		const rest = books.filter((b) => b.id !== id);
		onChange(rest.length > 0 ? rest : [THIS_REVIEW]);
	};
	return (
		<Row>
			{books.map((book) => (
				<BookChip
					key={book.id}
					book={book}
					onRemove={book.id === REVIEW_BOOK ? undefined : () => remove(book.id)}
				/>
			))}
			<li>
				<AddBookButton
					open={picking}
					onClick={() => {
						create.reset();
						setPicking((p) => !p);
					}}
				/>
			</li>
			{picking && (
				<li className="contents">
					<BookPicker
						title="Put in a book"
						exclude={new Set(books.map((b) => b.id))}
						thisReview={!books.some((b) => b.id === REVIEW_BOOK)}
						busy={create.isPending}
						error={create.error}
						onClose={() => setPicking(false)}
						onPick={add}
						// Created, not used: Add names it, and only then does the
						// review use it (a cancelled Add leaves the review as it was).
						onCreate={(name) => create.mutate({ name }, { onSuccess: add })}
					/>
				</li>
			)}
		</Row>
	);
}
