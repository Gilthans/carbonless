import { LinkIcon, PlusIcon } from "@primer/octicons-react";
import { useEffect, useId, useState } from "react";
import {
	type BookRef,
	GLOSSARY_LIMITS,
	type GlossaryEntry,
	normalizeTerm,
	similarEntries,
} from "../../../shared/glossary";
import { Tooltip } from "../../Tooltip";
import {
	bookIds,
	THIS_REVIEW,
	useAddSynonym,
	useDefine,
	useGlossary,
} from "../api";
import { replaceGlossary } from "../drawerStore";
import { DraftBooks } from "./Books";
import { sameBooks, termProblem } from "./Edit";
import {
	Counted,
	FIELD,
	FirstLine,
	Heading,
	PRIMARY,
	ReadFailed,
	SECONDARY,
	SkeletonRows,
	WriteFailed,
} from "./parts";

/** The entry whose term or a synonym is exactly `text` (normalized), if any. */
export function exactEntry(
	entries: readonly GlossaryEntry[],
	text: string,
): GlossaryEntry | undefined {
	const wanted = normalizeTerm(text);
	if (!wanted) return undefined;
	return entries.find((e) =>
		[e.term, ...e.synonyms].some((n) => normalizeTerm(n) === wanted),
	);
}

/**
 * "Add new term", opened by the Glossary action with the selection: a new
 * entry (term prefilled, definition focused), or, under "OR: add as a
 * synonym of…", the selection as a synonym of one of the 5 entries most
 * like it (none with an empty glossary). A selection that already names
 * an entry opens that entry instead.
 */
export function AddPane(props: { text: string }) {
	const glossary = useGlossary();
	const { entries, isPending, isError } = glossary;
	// Once this pane writes (Add, + synonym) the selection names an entry
	// because of that write: the write's own answer moves the pane, never
	// the "Already defined" redirect.
	const [wrote, setWrote] = useState(false);
	const already =
		entries && !wrote ? exactEntry(entries, props.text) : undefined;
	useEffect(() => {
		if (already)
			replaceGlossary({ kind: "entry", id: already.id, already: true });
	}, [already]);
	if (already) return null;
	const onWrite = () => setWrote(true);
	return (
		<div className="space-y-5">
			<p
				data-testid="glossary-selection"
				className="truncate rounded-md bg-overlay px-3 py-1.5 font-mono text-sm text-ink"
			>
				{props.text}
			</p>
			{isPending ? (
				<SkeletonRows label="Loading the glossary" rows={2} />
			) : isError || !entries ? (
				<ReadFailed />
			) : (
				<>
					<NewTerm text={props.text} glossary={glossary} onWrite={onWrite} />
					<Similar text={props.text} entries={entries} onWrite={onWrite} />
				</>
			)}
		</div>
	);
}

function NewTerm(props: {
	text: string;
	glossary: ReturnType<typeof useGlossary>;
	onWrite: () => void;
}) {
	const id = useId();
	const [term, setTerm] = useState(props.text);
	const [definition, setDefinition] = useState("");
	const [books, setBooks] = useState<BookRef[]>([THIS_REVIEW]);
	const define = useDefine();
	// Names are unique inside a book: checked against the books it goes to.
	const problem = termProblem(sameBooks(props.glossary, books), {
		term,
		synonyms: [],
		definition,
	});
	const add = () => {
		if (problem || define.isPending) return;
		props.onWrite();
		define.mutate(
			{ term: term.trim(), synonyms: [], definition, books: bookIds(books) },
			{
				onSuccess: (entry) => replaceGlossary({ kind: "entry", id: entry.id }),
			},
		);
	};
	return (
		<form
			data-testid="glossary-add"
			className="space-y-3"
			onSubmit={(e) => {
				e.preventDefault();
				add();
			}}
		>
			<Heading icon={<PlusIcon size={14} aria-hidden />}>New term</Heading>
			<Counted
				label="Term"
				htmlFor={`${id}-term`}
				length={term.trim().length}
				limit={GLOSSARY_LIMITS.term}
			>
				<input
					id={`${id}-term`}
					value={term}
					onChange={(e) => setTerm(e.target.value)}
					className={`${FIELD} h-10 font-mono`}
				/>
			</Counted>
			<Counted
				label="Definition"
				htmlFor={`${id}-definition`}
				length={definition.length}
				limit={GLOSSARY_LIMITS.definition}
			>
				<textarea
					id={`${id}-definition`}
					value={definition}
					rows={4}
					// biome-ignore lint/a11y/noAutofocus: the reviewer opened the pane to write this.
					autoFocus
					onChange={(e) => setDefinition(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
							e.preventDefault();
							add();
						}
					}}
					className={`${FIELD} min-h-24 resize-y`}
				/>
			</Counted>
			<DraftBooks books={books} onChange={setBooks} />
			{problem && (
				<p data-testid="glossary-problem" className="text-sm text-bad">
					{problem}
				</p>
			)}
			<WriteFailed error={define.error} />
			<div className="flex justify-end">
				<button
					type="submit"
					disabled={problem !== null || define.isPending}
					className={PRIMARY}
				>
					Add
				</button>
			</div>
		</form>
	);
}

function Similar(props: {
	text: string;
	entries: readonly GlossaryEntry[];
	onWrite: () => void;
}) {
	const add = useAddSynonym();
	const similar = similarEntries(props.entries, props.text, 5);
	if (similar.length === 0) return null;
	return (
		<section aria-label="Add as a synonym" className="space-y-2">
			<Heading icon={<LinkIcon size={14} aria-hidden />}>
				OR: add as a synonym of…
			</Heading>
			<ul data-testid="glossary-similar" className="space-y-1.5">
				{similar.map((entry) => {
					const full = entry.synonyms.length >= GLOSSARY_LIMITS.synonyms;
					return (
						<li
							key={entry.id}
							data-entry={entry.id}
							className="flex items-center gap-2 rounded-md border border-line bg-raised py-1 pr-1 pl-3"
						>
							<span className="min-w-0 flex-1">
								<span className="block truncate font-mono text-sm font-semibold text-ink">
									{entry.term}
								</span>
								{entry.definition && (
									<span
										data-testid="glossary-first-line"
										className="block truncate text-xs text-muted"
									>
										<FirstLine text={entry.definition} />
									</span>
								)}
							</span>
							<Tooltip
								content={
									full
										? `${GLOSSARY_LIMITS.synonyms} synonyms at most`
										: `Add as a synonym of ${entry.term}`
								}
							>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										aria-label={`Add as a synonym of ${entry.term}`}
										disabled={full || add.isPending}
										onClick={() => {
											props.onWrite();
											add.mutate(
												{ id: entry.id, synonym: props.text },
												{
													onSuccess: () =>
														replaceGlossary({ kind: "entry", id: entry.id }),
												},
											);
										}}
										className={SECONDARY}
									>
										<PlusIcon size={14} aria-hidden />
										synonym
									</button>
								)}
							</Tooltip>
						</li>
					);
				})}
			</ul>
			<WriteFailed error={add.error} />
		</section>
	);
}
