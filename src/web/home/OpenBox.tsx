import { RepoIcon, SearchIcon } from "@primer/octicons-react";
import { type KeyboardEvent, useId, useRef, useState } from "react";
import { RelativeTime } from "../RelativeTime";
import { SpinnerIcon } from "../Spinner";
import { useShortcut, useShortcutHelp } from "../shortcuts";
import { goTo, prPath } from "./homeApi";
import { Avatar } from "./PrRow";
import {
	Marked,
	type SearchOption,
	STATE_ICON,
	useKeepHighlight,
	usePrSearch,
} from "./prSearch";
import { SuggestionList, useSuggestionKeys } from "./Suggestions";

type Option = SearchOption;

const HELP = [
	{ keys: "Escape", label: "Close the list", group: "Home" as const },
	{ keys: "ArrowDown", label: "Next suggestion", group: "Home" as const },
	{ keys: "ArrowUp", label: "Previous suggestion", group: "Home" as const },
	{ keys: "Enter", label: "Open the suggestion", group: "Home" as const },
	{ keys: "Tab", label: "Complete a repo", group: "Home" as const },
];

/** Where an option leads: a PR's review page; a repo only fills the box. */
const hrefOf = (o: Option): string | undefined =>
	o.kind === "repo" ? undefined : prPath(o.kind === "pr" ? o.pr : o);

/**
 * Open any PR from one box: a pasted URL or `owner/repo#n` opens at once;
 * a bare number lists that PR in each of the view's and recent reviews'
 * repos; other text searches repos and PR titles together; a repo chosen with Tab
 * or Enter fills `owner/repo ` and lists its PRs, ready for title words.
 * An ARIA combobox: arrows move, Enter picks, Escape closes, `/` focuses.
 */
export function OpenBox(props: { className?: string }) {
	const [q, setQ] = useState("");
	const [open, setOpen] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const listId = useId();
	const optionId = useId();
	useShortcut({
		keys: "/",
		label: "Open a pull request",
		group: "Home",
		run: () => {
			input.current?.focus();
			setOpen(true);
		},
	});
	useShortcutHelp(HELP);

	const search = usePrSearch(q);
	const { parsed, groups, words, options, error, coming, pending, none } =
		search;
	const reposPending = search.reposPending;
	// While the first answer for what's typed is coming, the box's own
	// spinner says so; the list opens with something to show.
	const listOpen =
		open &&
		q.trim() !== "" &&
		(options.length > 0 || (pending && !coming) || !!error || none);
	const keys = useSuggestionKeys({
		count: options.length,
		listOpen,
		onOpen: () => setOpen(true),
		onClose: () => setOpen(false),
	});
	const current = keys.current;
	useKeepHighlight(q, search, keys);

	const choose = (option: Option | undefined) => {
		if (!option) return;
		if (option.kind === "repo") {
			setQ(`${option.repo.name} `);
			keys.reset();
			setOpen(true);
			input.current?.focus();
			return;
		}
		const href = hrefOf(option);
		if (href) goTo(href);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (keys.onKeyDown(e)) return;
		if (e.key === "Enter") {
			e.preventDefault();
			if (parsed.kind === "pr") choose(options[0]);
			else if (listOpen) choose(options[current]);
		} else if (e.key === "Tab" && !e.shiftKey) {
			const option = options[current];
			if (listOpen && option?.kind === "repo") {
				e.preventDefault();
				choose(option);
			}
		}
	};

	return (
		<div className={`relative min-w-0 ${props.className ?? ""}`}>
			<search>
				<form
					onSubmit={(e) => {
						e.preventDefault();
						if (parsed.kind === "pr") choose(options[0]);
						else choose(options[current]);
					}}
					className="flex h-10 overflow-hidden rounded-lg border border-line-strong bg-code focus-within:border-accent focus-within:ring-3 focus-within:ring-accent/25"
				>
					<SearchIcon
						aria-hidden
						className="my-auto ml-3 shrink-0 text-faint"
					/>
					<input
						ref={input}
						role="combobox"
						data-unsent="ignore"
						aria-label="Open a pull request"
						aria-autocomplete="list"
						aria-expanded={listOpen}
						aria-controls={listId}
						aria-activedescendant={
							listOpen && options.length > 0
								? `${optionId}-${current}`
								: undefined
						}
						placeholder="PR URL, #123, repo_name, PR title..."
						value={q}
						onChange={(e) => {
							setQ(e.target.value);
							keys.reset();
							setOpen(true);
						}}
						onFocus={() => setOpen(true)}
						onBlur={() => setOpen(false)}
						onKeyDown={onKeyDown}
						autoComplete="off"
						spellCheck={false}
						className="min-w-0 flex-1 bg-transparent px-2.5 text-sm text-ink outline-none placeholder:text-faint"
					/>
					{/* Always mounted, so a screen reader hears it start; as wide
					    as its spinner, so the input never narrows when it spins. */}
					<span
						role="status"
						className="my-auto mr-2 flex w-3 shrink-0 items-center text-faint"
					>
						{pending && (
							<>
								<SpinnerIcon size={12} />
								<span className="sr-only">
									{reposPending ? "Loading your repos" : "Searching GitHub"}
								</span>
							</>
						)}
					</span>
					<button
						type="submit"
						className="cta shrink-0 px-3.5 text-sm font-semibold text-ink hover:brightness-110 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
					>
						Open
					</button>
				</form>
			</search>
			{listOpen && (
				<SuggestionList
					listId={listId}
					optionId={optionId}
					groups={groups}
					current={current}
					onChoose={choose}
					href={hrefOf}
					onHover={keys.setActive}
					error={error}
					empty="No matches"
					className="absolute inset-x-0 top-full z-40 mt-1"
					render={(option, selected) => (
						<OptionBody option={option} words={words} selected={selected} />
					)}
				/>
			)}
		</div>
	);
}

function OptionBody(props: {
	option: Option;
	words: string[];
	selected: boolean;
}) {
	const { option, words } = props;
	if (option.kind === "repo") {
		const { repo } = option;
		return (
			<>
				<RepoIcon size={14} aria-hidden className="shrink-0 text-muted" />
				<span className="min-w-0 flex-1 truncate">
					<Marked text={repo.name} words={words} />
				</span>
				<span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-muted">
					{repo.inView
						? repo.openCount !== null && `${repo.openCount} open`
						: "not in view"}
					{props.selected && (
						<kbd className="hidden rounded border border-edge px-1 sm:inline">
							Tab
						</kbd>
					)}
				</span>
			</>
		);
	}
	if (option.kind === "open") {
		return (
			<span className="min-w-0 flex-1 truncate">
				{option.owner}/{option.repo}
				<span className="text-muted">#{option.number}</span>
			</span>
		);
	}
	const { pr } = option;
	return (
		<>
			{option.numbered ? (
				<span className="max-w-[45%] shrink-0 truncate text-muted">
					{pr.owner}/{pr.repo}
				</span>
			) : (
				<span className="shrink-0 text-muted tabular-nums">#{pr.number}</span>
			)}
			<span className="min-w-0 flex-1 truncate">
				<Marked text={pr.title} words={words} />
			</span>
			{pr.hidden && (
				<span className="shrink-0 rounded border border-edge px-1 text-xs text-muted">
					{pr.hidden}
				</span>
			)}
			<span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-muted">
				{!option.numbered && (
					<span className="hidden sm:inline">
						{pr.owner}/{pr.repo}
					</span>
				)}
				{STATE_ICON[pr.state]}
				<Avatar person={pr.author} size={16} />
				<RelativeTime iso={pr.updatedAt} />
			</span>
		</>
	);
}
