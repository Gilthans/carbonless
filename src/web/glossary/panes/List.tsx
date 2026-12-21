import {
	AlertIcon,
	BookIcon,
	KebabHorizontalIcon,
	PlusIcon,
	SearchIcon,
	TrashIcon,
} from "@primer/octicons-react";
import { useEffect, useId, useState } from "react";
import {
	BOOK_LIMITS,
	type GlossaryEntry,
	normalizeTerm,
	type UsedBook,
} from "../../../shared/glossary";
import { SkullGlyph } from "../../brand/Calavera";
import { Flourish, SMALL_FLOURISH } from "../../brand/Filigree";
import { ARMED_TONE, useConfirmArm } from "../../confirmArm";
import { SkeletonBar, Spinner } from "../../Spinner";
import { Tooltip } from "../../Tooltip";
import {
	inBook,
	REVIEW_BOOK,
	THIS_REVIEW,
	useAddBook,
	useBookInReview,
	useCreateBook,
	useDeleteBook,
	useGlossary,
	useMyBooks,
	useRemoveBook,
	useRenameBook,
} from "../api";
import { BookPicker, bookNameProblem, PickerShell } from "../BookPicker";
import { goGlossary, setBookFilter, useBookFilter } from "../drawerStore";
import { AgentMark } from "../GlossaryCard";
import { ReviewPicker } from "../ReviewPicker";
import { offerBookUndo } from "../UndoToast";
import {
	BookChips,
	ClashCount,
	Counted,
	FIELD,
	FirstLine,
	ICON_BUTTON,
	PRIMARY,
	ReadFailed,
	SECONDARY,
	SkeletonRows,
	WriteFailed,
} from "./parts";

/** Whether `entry`'s term or a synonym holds `query`, both normalized as matching does. */
export function entryMatches(entry: GlossaryEntry, query: string): boolean {
	const q = normalizeTerm(query);
	if (!q) return true;
	return [entry.term, ...entry.synonyms].some((name) =>
		normalizeTerm(name).includes(q),
	);
}

/** A–Z by term, ignoring case. */
const byTerm = (a: GlossaryEntry, b: GlossaryEntry) =>
	a.term.localeCompare(b.term, undefined, { sensitivity: "base" });

/**
 * Every entry, A–Z: term, synonyms, the definition's first line, ✨ for
 * the agent's, its books' chips and a clash's count; a search box filters
 * by term and synonym. Above it, the books strip (CAR-377): All, This
 * review, each book the review uses, + Add book; a book picked filters the
 * list to all its terms (those a clash hides too), under its header and
 * menu. Skeleton rows while loading; the empty state only once the answer
 * says empty.
 */
export function ListPane() {
	const { entries, hidden, books, isPending, isError } = useGlossary();
	const filter = useBookFilter();
	const [query, setQuery] = useState("");
	// The book went (removed, deleted, here or elsewhere): back to All.
	const gone =
		filter !== null &&
		filter !== REVIEW_BOOK &&
		books !== undefined &&
		!books.some((b) => b.id === filter);
	useEffect(() => {
		if (gone) setBookFilter(null);
	}, [gone]);
	const inView =
		entries &&
		(filter === null || gone
			? entries
			: [...entries, ...(hidden ?? [])]
					.filter((e) => inBook(e, filter))
					.sort(byTerm));
	const shown = inView?.filter((e) => entryMatches(e, query));
	const used = books?.find((b) => b.id === filter);
	const book = filter === REVIEW_BOOK ? { ...THIS_REVIEW } : used;
	// The filtered book couldn't be read: an error, never "0 terms" or an
	// empty list (principle 8).
	const failed = used?.state === "error";
	return (
		<div className="space-y-3">
			<Strip books={books} pending={isPending} filter={gone ? null : filter} />
			{book && inView && (
				<BookHeader book={book} count={failed ? undefined : inView.length} />
			)}
			<div className="relative">
				<SearchIcon
					size={16}
					aria-hidden
					className="pointer-events-none absolute top-3 left-3 text-muted"
				/>
				<input
					type="search"
					aria-label="Search terms"
					placeholder="Search terms"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					className="block h-10 w-full min-w-0 rounded-md border border-line-strong bg-raised pr-3 pl-9 text-sm text-ink placeholder:text-faint focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent"
				/>
			</div>
			{isPending ? (
				<SkeletonRows label="Loading the glossary" />
			) : isError || !inView ? (
				<ReadFailed />
			) : failed && used ? (
				<BookReadFailed name={used.name} />
			) : inView.length === 0 ? (
				<p data-testid="glossary-empty" className="text-sm text-muted">
					<SkullGlyph className="mr-1.5" />
					No terms yet
				</p>
			) : shown && shown.length === 0 ? (
				<p data-testid="glossary-no-match" className="text-sm text-muted">
					<SkullGlyph className="mr-1.5" />
					No match
				</p>
			) : (
				<ul data-testid="glossary-list" className="-mx-4 divide-y divide-line">
					{shown?.map((entry) => (
						<li key={entry.id}>
							<button
								type="button"
								data-testid="glossary-row"
								data-entry={entry.id}
								onClick={() => goGlossary({ kind: "entry", id: entry.id })}
								className="block min-h-12 w-full px-4 py-2 text-left hover:bg-overlay focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
							>
								<span className="flex min-w-0 items-center gap-1">
									<span className="min-w-0 truncate font-mono text-sm font-semibold text-ink">
										{entry.term}
									</span>
									{entry.by === "ai" && <AgentMark small />}
									<ClashCount entry={entry} hidden={hidden} />
									{entry.synonyms.length > 0 && (
										<span className="min-w-0 truncate font-mono text-xs text-muted">
											{entry.synonyms.join(", ")}
										</span>
									)}
									<BookChips entry={entry} except={filter} />
								</span>
								{entry.definition && (
									<span
										data-testid="glossary-first-line"
										className="block truncate text-xs text-ink-soft"
									>
										<FirstLine text={entry.definition} />
									</span>
								)}
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

const STRIP_CHIP =
	"flex h-10 shrink-0 items-center gap-1 rounded-full border px-3 text-xs whitespace-nowrap focus-visible:outline-2 focus-visible:outline-accent";
const chipTone = (on: boolean) =>
	on
		? "border-accent bg-pressed text-ink"
		: "border-line-strong text-ink-soft hover:bg-overlay hover:text-ink";

/**
 * The books strip: All, This review, the used books (precedence order),
 * + Add book. Scrolls sideways; on a phone it wraps to two lines at most,
 * then scrolls.
 */
function Strip(props: {
	books: UsedBook[] | undefined;
	pending: boolean;
	filter: string | null;
}) {
	const { refetch, isFetching } = useGlossary();
	const [picking, setPicking] = useState(false);
	const add = useAddBook();
	const create = useCreateBook();
	const pick = (id: string | null) => setBookFilter(id);
	// Named by their content: a book's name, and its left-out warning.
	const chip = (id: string | null, label: React.ReactNode) => (
		<button
			type="button"
			aria-pressed={props.filter === id}
			data-testid="glossary-strip-book"
			data-book={id ?? "all"}
			onClick={() => pick(id)}
			className={`${STRIP_CHIP} ${chipTone(props.filter === id)}`}
		>
			{label}
		</button>
	);
	return (
		<div className="relative">
			<nav
				aria-label="Books"
				aria-busy={props.pending || undefined}
				data-testid="glossary-strip"
				className="flex gap-1.5 overflow-x-auto pb-0.5 max-sm:max-h-[5.5rem] max-sm:flex-wrap max-sm:overflow-y-auto"
			>
				{chip(null, "All")}
				{chip(REVIEW_BOOK, THIS_REVIEW.name)}
				{props.pending ? (
					<span
						role="status"
						aria-label="Loading the books"
						className="flex h-10 w-20 shrink-0 items-center"
					>
						<SkeletonBar className="w-full" />
					</span>
				) : (
					props.books?.map((book) =>
						book.state === "error" ? (
							<fieldset
								key={book.id}
								data-testid="glossary-strip-book"
								data-book={book.id}
								data-state="error"
								aria-label={`Couldn't read ${book.name}`}
								className={`${STRIP_CHIP} border-bad pr-0 text-bad`}
							>
								<AlertIcon size={12} aria-hidden />
								<span className="max-w-40 truncate">{book.name}</span>
								{isFetching ? (
									<span className="flex h-10 w-14 items-center justify-center">
										<Spinner label={`Reading ${book.name}`} />
									</span>
								) : (
									<Tooltip
										content={`Couldn't read ${book.name}`}
										describe={false}
									>
										{(trigger) => (
											<button
												type="button"
												{...trigger}
												aria-label={`Retry ${book.name}`}
												onClick={refetch}
												className="-my-px flex h-10 items-center rounded-full px-3 font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
											>
												Retry
											</button>
										)}
									</Tooltip>
								)}
							</fieldset>
						) : (
							<span key={book.id} className="flex shrink-0 items-center">
								{chip(
									book.id,
									<>
										<BookIcon size={12} aria-hidden className="text-muted" />
										<span className="max-w-40 truncate">{book.name}</span>
										{book.dropped ? <Dropped dropped={book.dropped} /> : null}
									</>,
								)}
							</span>
						),
					)
				)}
				<button
					type="button"
					aria-haspopup="dialog"
					aria-expanded={picking}
					data-testid="glossary-add-book"
					// Until the review's books are known, the picker can't
					// leave out the ones it already uses.
					disabled={props.pending}
					onClick={() => {
						// A fresh open shows no old failure.
						add.reset();
						create.reset();
						setPicking((p) => !p);
					}}
					className={`${STRIP_CHIP} border-dashed border-line-strong text-muted hover:bg-overlay hover:text-ink disabled:text-faint disabled:hover:bg-transparent`}
				>
					<PlusIcon size={12} aria-hidden />
					Add book
				</button>
			</nav>
			{picking && (
				<BookPicker
					title="Add a book"
					exclude={new Set(props.books?.map((b) => b.id) ?? [])}
					busy={add.isPending || create.isPending}
					error={add.error ?? create.error}
					onClose={() => setPicking(false)}
					onPick={(book) =>
						add.mutate(book.id, { onSuccess: () => setPicking(false) })
					}
					onCreate={(name) =>
						create.mutate(
							{ name, use: true },
							{ onSuccess: () => setPicking(false) },
						)
					}
				/>
			)}
		</div>
	);
}

/** A filtered book that couldn't be read: why, and Retry (a spinner while it reads). */
function BookReadFailed(props: { name: string }) {
	const { refetch, isFetching } = useGlossary();
	return (
		<p
			role="alert"
			data-testid="glossary-book-failed"
			aria-busy={isFetching || undefined}
			className="flex flex-wrap items-center gap-2 text-sm text-bad"
		>
			<AlertIcon size={14} aria-hidden />
			<span className="min-w-0 truncate">Couldn't read {props.name}</span>
			{isFetching ? (
				<span className="flex h-10 w-16 items-center justify-center">
					<Spinner label={`Reading ${props.name}`} />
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

/** A book past the review's limit: how many of its terms are left out. */
function Dropped(props: { dropped: number }) {
	const text = `${props.dropped} left out: ${BOOK_LIMITS.perReview.toLocaleString("en")} terms at most`;
	return (
		<span
			role="img"
			aria-label={text}
			title={text}
			data-testid="glossary-book-dropped"
			className="text-warn"
		>
			<AlertIcon size={12} aria-hidden />
		</span>
	);
}

/**
 * A flourish beside the book's name: it shrinks away before the name
 * truncates (a far larger share of the shrink than the name's).
 */
const GIVE_WAY = "flex min-w-0 shrink-[99]";

/** A filtered book's header: its name, its count, and (not for This review) its menu. */
function BookHeader(props: {
	book: { id: string; name: string };
	/** Unknown (the book's read failed): no count shown. */
	count?: number;
}) {
	const { book } = props;
	const [menu, setMenu] = useState<null | "menu" | "use">(null);
	const [renaming, setRenaming] = useState(false);
	const use = useBookInReview();
	const own = book.id !== REVIEW_BOOK;
	if (renaming) return <Rename book={book} onDone={() => setRenaming(false)} />;
	return (
		<div data-testid="glossary-book-header" className="space-y-1">
			<div className="relative flex min-h-10 items-center gap-1.5">
				{/* Between flourishes like Home's section labels (CAR-390). */}
				<span className={GIVE_WAY}>
					<Flourish mirror size={SMALL_FLOURISH} />
				</span>
				{own && (
					<BookIcon size={16} aria-hidden className="shrink-0 text-muted" />
				)}
				<h3
					data-testid="glossary-book-name"
					className="min-w-0 truncate font-semibold text-ink"
				>
					{book.name}
				</h3>
				{props.count !== undefined && (
					<span
						data-testid="glossary-book-count"
						className="shrink-0 text-xs text-muted tabular-nums"
					>
						{props.count === 1 ? "1 term" : `${props.count} terms`}
					</span>
				)}
				<span className={GIVE_WAY}>
					<Flourish size={SMALL_FLOURISH} />
				</span>
				<span className="ml-auto" />
				{own && (
					<Tooltip content="Book actions" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-label="Book actions"
								aria-haspopup="dialog"
								aria-expanded={menu !== null}
								onClick={() => setMenu((m) => (m ? null : "menu"))}
								className={ICON_BUTTON}
							>
								<KebabHorizontalIcon size={16} aria-hidden />
							</button>
						)}
					</Tooltip>
				)}
				{menu === "menu" && (
					<div className="absolute top-full right-0 w-72">
						<BookMenu
							book={book}
							onClose={() => setMenu(null)}
							onRename={() => {
								setMenu(null);
								setRenaming(true);
							}}
							onUse={() => setMenu("use")}
						/>
					</div>
				)}
				{menu === "use" && (
					<div className="absolute top-full right-0 w-72">
						<ReviewPicker
							title={`Use ${book.name} in…`}
							busy={use.isPending}
							onClose={() => setMenu(null)}
							onPick={(review) =>
								use.mutate(
									{ book: book.id, review },
									{ onSuccess: () => setMenu(null) },
								)
							}
						>
							<WriteFailed error={use.error} />
						</ReviewPicker>
					</div>
				)}
			</div>
		</div>
	);
}

const MENU_ITEM_BASE =
	"flex min-h-10 w-full items-center gap-2 rounded-md px-2.5 text-left text-sm focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint";
const MENU_ITEM = `${MENU_ITEM_BASE} text-ink hover:bg-pressed`;
/** An armed item: the warning tone, hovered or not. */
const MENU_ITEM_ARMED = `${MENU_ITEM_BASE} ${ARMED_TONE} hover:bg-warn/25`;

/** What an armed item asks, for its second click. */
const CONFIRM = {
	remove: "Remove? Click again",
	delete: "Delete? Click again",
} as const;

/**
 * A book's menu. Remove from this review and Delete book ask first: the
 * first click arms the item (its question as its name, said aloud too),
 * a second click does it; it disarms after a while, on leaving the item,
 * on another item, or as the menu closes (Escape too: `useConfirmArm`).
 */
function BookMenu(props: {
	book: { id: string; name: string };
	onClose: () => void;
	onRename: () => void;
	onUse: () => void;
}) {
	const { book } = props;
	const remove = useRemoveBook();
	const del = useDeleteBook();
	const arm = useConfirmArm<keyof typeof CONFIRM>();
	/** An item that asks first: its text is its question while armed. */
	const confirmable = (
		key: keyof typeof CONFIRM,
		idle: string,
		act: () => void,
	) => {
		const armed = arm.armed === key;
		return {
			armed,
			text: armed ? CONFIRM[key] : idle,
			props: {
				"data-armed": armed || undefined,
				"data-clicks-from":
					armed && arm.clicksFrom !== undefined
						? Math.ceil(arm.clicksFrom)
						: undefined,
				onClick: () => {
					if (arm.press(key)) act();
				},
				onBlur: () => {
					if (armed) arm.disarm();
				},
			},
		};
	};
	const removeItem = confirmable("remove", "Remove from this review", () =>
		remove.mutate(book.id, {
			onSuccess: () => {
				props.onClose();
				setBookFilter(null);
			},
		}),
	);
	const deleteItem = confirmable("delete", "Delete book", () =>
		del.mutate(book.id, {
			onSuccess: () => {
				props.onClose();
				setBookFilter(null);
				offerBookUndo({ id: book.id, name: book.name });
			},
		}),
	);
	return (
		<PickerShell
			title={book.name}
			onClose={props.onClose}
			testId="glossary-book-menu"
		>
			<button
				type="button"
				className={MENU_ITEM}
				onClick={() => {
					arm.disarm();
					props.onRename();
				}}
			>
				Rename
			</button>
			<button
				type="button"
				className={MENU_ITEM}
				onClick={() => {
					arm.disarm();
					props.onUse();
				}}
			>
				Use in another review…
			</button>
			<button
				type="button"
				disabled={remove.isPending}
				{...removeItem.props}
				className={removeItem.armed ? MENU_ITEM_ARMED : MENU_ITEM}
			>
				{removeItem.text}
			</button>
			<button
				type="button"
				disabled={del.isPending}
				{...deleteItem.props}
				className={
					deleteItem.armed
						? MENU_ITEM_ARMED
						: `${MENU_ITEM_BASE} text-bad hover:bg-pressed`
				}
			>
				<TrashIcon size={14} aria-hidden />
				{deleteItem.text}
			</button>
			{/* The question, said aloud as it arms. */}
			<span role="status" className="sr-only">
				{arm.armed ? CONFIRM[arm.armed] : ""}
			</span>
			<WriteFailed error={remove.error ?? del.error} />
		</PickerShell>
	);
}

function Rename(props: {
	book: { id: string; name: string };
	onDone: () => void;
}) {
	const id = useId();
	const [name, setName] = useState(props.book.name);
	const rename = useRenameBook();
	const mine = useMyBooks();
	const problem =
		name.trim().length === 0
			? "name is empty"
			: bookNameProblem(name, mine.data ?? [], props.book.id);
	const save = () => {
		if (problem || rename.isPending) return;
		if (name.trim() === props.book.name) return props.onDone();
		rename.mutate(
			{ book: props.book.id, name: name.trim() },
			{ onSuccess: props.onDone },
		);
	};
	return (
		<form
			data-testid="glossary-book-rename"
			className="space-y-2"
			onSubmit={(e) => {
				e.preventDefault();
				save();
			}}
		>
			<Counted
				label="Book name"
				htmlFor={`${id}-name`}
				length={name.trim().length}
				limit={BOOK_LIMITS.name}
			>
				<input
					id={`${id}-name`}
					value={name}
					// biome-ignore lint/a11y/noAutofocus: Rename was pressed to type this.
					autoFocus
					onChange={(e) => setName(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							e.stopPropagation();
							props.onDone();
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
			<WriteFailed error={rename.error} />
			<div className="flex justify-end gap-2">
				<button type="button" onClick={props.onDone} className={SECONDARY}>
					Cancel
				</button>
				<button
					type="submit"
					disabled={problem !== null || rename.isPending}
					className={PRIMARY}
				>
					Save
				</button>
			</div>
		</form>
	);
}
