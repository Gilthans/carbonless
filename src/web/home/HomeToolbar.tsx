import {
	GitPullRequestDraftIcon,
	GitPullRequestIcon,
	PeopleIcon,
	PersonIcon,
	SortAscIcon,
	SortDescIcon,
	XIcon,
} from "@primer/octicons-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { HomeRow } from "../../shared/home";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { authorsOf, type HomeFilters, isAuthor } from "./homeFilter";
import { ariaSort, type HomeSort, primary, type SortKey } from "./homeSort";
import { Avatar, SORT_COLUMNS, SortArrow } from "./PrRow";

/** A chip: 40px tall for a coarse pointer, accent when pressed, as the repo chips are. */
const chipClass = (pressed: boolean) =>
	`inline-flex h-8 max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs any-pointer-coarse:h-10 any-pointer-coarse:px-3 focus-visible:outline-2 focus-visible:outline-accent ${
		pressed
			? "border-accent bg-accent/15 text-ink"
			: "border-edge bg-raised text-ink-soft hover:text-ink"
	}`;

const panelClass =
	"absolute top-full z-40 mt-2 max-w-full rounded-lg border border-edge bg-overlay p-1.5 shadow-float";

const itemClass =
	"flex min-h-10 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-ink hover:bg-raised focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";

type Open = "authors" | "sort" | null;

/**
 * Home's quick filters and, below lg (no column header there), its sort
 * (CAR-453): My PRs, PRs by…, Non-draft and Draft, each narrowing every
 * section; together they combine. One row, wrapping on a phone. Its
 * popovers open under the row, inside it, so a phone never scrolls sideways.
 */
export function HomeToolbar(props: {
	filters: HomeFilters;
	onFilters: (f: HomeFilters) => void;
	sort: HomeSort;
	onSort: (key: SortKey) => void;
	viewer: string;
	/** Every row Home has (all sections): the authors PRs by… offers. */
	rows: HomeRow[];
	/** More rows are still coming: the author list says so, never "none". */
	loading: boolean;
}) {
	const { filters, onFilters, viewer } = props;
	const [open, setOpen] = useState<Open>(null);
	const bar = useRef<HTMLDivElement>(null);
	const authorsButton = useRef<HTMLButtonElement>(null);
	const sortButton = useRef<HTMLButtonElement>(null);
	// A popover closes on Escape (focus back on its chip) and on a press or
	// focus outside the row.
	useEffect(() => {
		if (!open) return;
		const outside = (e: Event) => {
			if (!bar.current?.contains(e.target as Node)) setOpen(null);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			(open === "authors" ? authorsButton : sortButton).current?.focus();
			setOpen(null);
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);
	const mine = viewer !== "" && isAuthor(filters, viewer);
	const other = filters.author && !mine ? filters.author : null;
	const setAuthor = (author: string | null) =>
		onFilters({ ...filters, author: author || null });
	const setDraft = (draft: HomeFilters["draft"]) =>
		onFilters({ ...filters, draft: filters.draft === draft ? null : draft });
	const first = primary(props.sort);
	const sortTitle = SORT_COLUMNS.find((c) => c.key === first.key)?.title ?? "";
	const direction = ariaSort(first);
	return (
		// biome-ignore lint/a11y/useSemanticElements: a flex row that wraps; a fieldset's min-content width would not.
		<div
			ref={bar}
			role="group"
			aria-label="Filters"
			data-testid="home-filters"
			className="relative flex flex-wrap items-center gap-2 px-1"
		>
			<Toggle
				pressed={mine}
				onClick={() => setAuthor(mine ? null : viewer)}
				// No login read (viewerError): nobody's PRs are "mine".
				disabled={viewer === ""}
				icon={<PersonIcon size={12} aria-hidden />}
			>
				My PRs
			</Toggle>
			<span className="inline-flex max-w-full items-center">
				<button
					ref={authorsButton}
					type="button"
					aria-haspopup="dialog"
					aria-expanded={open === "authors"}
					aria-label={other ? `PRs by: ${other}` : "PRs by…"}
					onClick={() => setOpen(open === "authors" ? null : "authors")}
					className={`${chipClass(other !== null)} ${other ? "rounded-r-none border-r-0" : ""}`}
				>
					<PeopleIcon size={12} aria-hidden />
					<span className="min-w-0 truncate">
						{other ? `PRs by: ${other}` : "PRs by…"}
					</span>
				</button>
				{other && (
					<Tooltip content="Clear author" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-label="Clear author"
								onClick={() => setAuthor(null)}
								// The chip's end, a button of its own (40px for touch).
								className="flex h-8 w-8 shrink-0 items-center justify-center rounded-r-full border border-l-0 border-accent bg-accent/15 text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent any-pointer-coarse:h-10 any-pointer-coarse:w-10"
							>
								<XIcon size={12} aria-hidden />
							</button>
						)}
					</Tooltip>
				)}
			</span>
			<Toggle
				pressed={filters.draft === "ready"}
				onClick={() => setDraft("ready")}
				icon={<GitPullRequestIcon size={12} aria-hidden />}
			>
				Non-draft
			</Toggle>
			<Toggle
				pressed={filters.draft === "draft"}
				onClick={() => setDraft("draft")}
				icon={<GitPullRequestDraftIcon size={12} aria-hidden />}
			>
				Draft
			</Toggle>
			{/* Below lg: the column header's sort, as a list of the columns. */}
			<button
				ref={sortButton}
				type="button"
				aria-expanded={open === "sort"}
				aria-label={`Sort by ${sortTitle}, ${direction}`}
				onClick={() => setOpen(open === "sort" ? null : "sort")}
				className={`${chipClass(false)} ml-auto lg:hidden`}
			>
				{direction === "ascending" ? (
					<SortAscIcon size={12} aria-hidden />
				) : (
					<SortDescIcon size={12} aria-hidden />
				)}
				{sortTitle}
			</button>
			{open === "authors" && (
				<AuthorPicker
					rows={props.rows}
					viewer={viewer}
					loading={props.loading}
					current={filters.author}
					onPick={(login) => {
						setAuthor(login);
						setOpen(null);
						authorsButton.current?.focus();
					}}
				/>
			)}
			{open === "sort" && (
				// biome-ignore lint/a11y/useSemanticElements: a popover list, as the bar above.
				<div
					role="group"
					aria-label="Sort by"
					className={`${panelClass} right-0 w-56 lg:hidden`}
				>
					{SORT_COLUMNS.map((c) => {
						const active = c.key === first.key;
						return (
							<button
								key={c.key}
								type="button"
								aria-pressed={active}
								onClick={() => {
									props.onSort(c.key);
									setOpen(null);
									sortButton.current?.focus();
								}}
								className={`${itemClass} ${active ? "font-semibold" : ""}`}
							>
								<span className="flex-1">{c.title}</span>
								{active && <SortArrow level={first} />}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}

function Toggle(props: {
	pressed: boolean;
	onClick: () => void;
	disabled?: boolean;
	icon: ReactNode;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-pressed={props.pressed}
			onClick={props.onClick}
			disabled={props.disabled}
			className={`${chipClass(props.pressed)} disabled:opacity-50`}
		>
			{props.icon}
			{props.children}
		</button>
	);
}

/**
 * PRs by…'s list: the authors of Home's rows, narrowed as you type
 * (plain text). While rows are still coming it spins below the ones in so
 * far, and never says none.
 */
function AuthorPicker(props: {
	rows: HomeRow[];
	viewer: string;
	loading: boolean;
	current: string | null;
	onPick: (login: string) => void;
}) {
	const [query, setQuery] = useState("");
	const people = authorsOf(props.rows, props.viewer, query);
	const same = (a: string, b: string | null) =>
		b !== null && a.toLowerCase() === b.toLowerCase();
	return (
		<div
			role="dialog"
			aria-label="PRs by"
			data-testid="author-picker"
			className={`${panelClass} left-0 w-72`}
		>
			<input
				type="search"
				// biome-ignore lint/a11y/noAutofocus: the picker opens to type in.
				autoFocus
				aria-label="Search authors"
				placeholder="Author"
				value={query}
				onChange={(e) => setQuery(e.target.value)}
				className="mb-1 h-10 w-full rounded-md border border-edge bg-surface px-2 text-sm text-ink placeholder:text-faint focus-visible:outline-2 focus-visible:outline-accent"
			/>
			<ul aria-label="Authors" className="max-h-72 overflow-y-auto">
				{people.map((p) => (
					<li key={p.login.toLowerCase()}>
						<button
							type="button"
							aria-current={same(p.login, props.current) || undefined}
							onClick={() => props.onPick(p.login)}
							className={`${itemClass} ${same(p.login, props.current) ? "font-semibold" : ""}`}
						>
							<Avatar person={p} me={same(p.login, props.viewer)} />
							<span className="min-w-0 truncate">{p.login}</span>
						</button>
					</li>
				))}
			</ul>
			{props.loading ? (
				<div aria-busy="true" className="flex min-h-10 items-center px-2">
					<Spinner label="Loading authors" size={14} testId="authors-loading" />
				</div>
			) : (
				people.length === 0 && (
					<p
						data-testid="authors-none"
						className="px-2 py-2 text-xs text-faint italic"
					>
						{query.trim() ? "No match" : "No authors"}
					</p>
				)
			)}
		</div>
	);
}
