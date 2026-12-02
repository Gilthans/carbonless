import { PlusIcon, XIcon } from "@primer/octicons-react";
import { useId, useState } from "react";
import {
	type BookRef,
	collision,
	GLOSSARY_LIMITS,
	type GlossaryEntry,
	glossaryProblem,
	normalizeTerm,
} from "../../../shared/glossary";
import { Tooltip } from "../../Tooltip";
import {
	findEntry,
	inBook,
	useAddSynonym,
	useDefine,
	useGlossary,
	useRemoveSynonym,
} from "../api";
import { backGlossary, replaceGlossary } from "../drawerStore";
import { EntryBooks } from "./Books";
import {
	Counted,
	FIELD,
	PRIMARY,
	ReadFailed,
	SECONDARY,
	SkeletonRows,
	WriteFailed,
} from "./parts";

/**
 * The entries a name may clash with (CAR-377): those sharing one of
 * `books`, shown or hidden. Names are unique inside a book; a clash
 * across books is allowed (This review's entry wins, then the books in
 * order).
 */
export function sameBooks(
	g: { entries?: GlossaryEntry[]; hidden?: GlossaryEntry[] },
	books: readonly BookRef[],
): GlossaryEntry[] {
	return [...(g.entries ?? []), ...(g.hidden ?? [])].filter((e) =>
		books.some((b) => inBook(e, b.id)),
	);
}

/** Why `term` can't be saved for entry `id` among `entries`, or null. */
export function termProblem(
	entries: readonly GlossaryEntry[],
	input: { id?: string; term: string; synonyms: string[]; definition: string },
): string | null {
	const limit = glossaryProblem({ ...input, term: input.term.trim() });
	if (limit) return limit;
	const other = collision(entries, { ...input, term: input.term.trim() });
	return other ? `Taken by ${other.term}` : null;
}

/**
 * Edits an entry: term and definition with their counts (Save off over a
 * limit or on a name another entry has, naming it), synonyms as chips
 * that add and remove at once (each its own event). Save makes an agent's
 * entry the reviewer's (✨ goes).
 */
export function EditPane(props: { id: string }) {
	const glossary = useGlossary();
	const { entries, isPending, isError } = glossary;
	if (isPending) return <SkeletonRows label="Loading the glossary" rows={1} />;
	if (isError || !entries) return <ReadFailed />;
	const entry = findEntry(glossary, props.id);
	if (!entry) {
		return (
			<p data-testid="glossary-entry-gone" className="text-sm text-muted">
				Not in the glossary
			</p>
		);
	}
	return (
		<EditForm
			key={entry.id}
			entry={entry}
			entries={sameBooks(glossary, entry.books)}
		/>
	);
}

function EditForm(props: {
	entry: GlossaryEntry;
	entries: readonly GlossaryEntry[];
}) {
	const { entry, entries } = props;
	const id = useId();
	const [term, setTerm] = useState(entry.term);
	const [definition, setDefinition] = useState(entry.definition);
	const define = useDefine();
	// The chips' writes live here: Save waits for them, so it never sends
	// a synonym list a chip write is still changing.
	const add = useAddSynonym();
	const remove = useRemoveSynonym();
	const chipsBusy = add.isPending || remove.isPending;
	const problem = termProblem(entries, {
		id: entry.id,
		term,
		synonyms: entry.synonyms,
		definition,
	});
	const save = () => {
		if (problem || define.isPending || chipsBusy) return;
		define.mutate(
			{
				id: entry.id,
				term: term.trim(),
				synonyms: entry.synonyms,
				definition,
			},
			{ onSuccess: () => replaceGlossary({ kind: "entry", id: entry.id }) },
		);
	};
	return (
		<form
			data-testid="glossary-edit"
			className="space-y-3"
			onSubmit={(e) => {
				e.preventDefault();
				save();
			}}
		>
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
					aria-invalid={
						problem?.startsWith("term") ||
						problem?.startsWith("Taken") ||
						undefined
					}
					className={`${FIELD} h-10 font-mono`}
				/>
			</Counted>
			<Synonyms entry={entry} entries={entries} add={add} remove={remove} />
			<EntryBooks entry={entry} />
			<Counted
				label="Definition"
				htmlFor={`${id}-definition`}
				length={definition.length}
				limit={GLOSSARY_LIMITS.definition}
			>
				<textarea
					id={`${id}-definition`}
					value={definition}
					rows={5}
					onChange={(e) => setDefinition(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
							e.preventDefault();
							save();
						}
					}}
					aria-invalid={problem?.startsWith("definition") || undefined}
					className={`${FIELD} min-h-28 resize-y`}
				/>
			</Counted>
			{problem && (
				<p data-testid="glossary-problem" className="text-sm text-bad">
					{problem}
				</p>
			)}
			<WriteFailed error={define.error} />
			<div className="flex justify-end gap-2">
				<button type="button" onClick={backGlossary} className={SECONDARY}>
					Cancel
				</button>
				<button
					type="submit"
					disabled={problem !== null || define.isPending || chipsBusy}
					className={PRIMARY}
				>
					Save
				</button>
			</div>
		</form>
	);
}

/** The entry's synonyms as chips; adding or removing one is written at once. */
function Synonyms(props: {
	entry: GlossaryEntry;
	entries: readonly GlossaryEntry[];
	add: ReturnType<typeof useAddSynonym>;
	remove: ReturnType<typeof useRemoveSynonym>;
}) {
	const { entry, entries } = props;
	const id = useId();
	const [text, setText] = useState("");
	const { add, remove } = props;
	const synonym = text.trim();
	const problem = !synonym
		? null
		: entry.synonyms.length >= GLOSSARY_LIMITS.synonyms
			? `${GLOSSARY_LIMITS.synonyms} synonyms at most`
			: synonym.length > GLOSSARY_LIMITS.term
				? `synonym is ${synonym.length} characters; the limit is ${GLOSSARY_LIMITS.term}`
				: normalizeTerm(synonym) === ""
					? "synonym has no letters or digits"
					: (() => {
							const other = collision(entries, {
								id: entry.id,
								term: synonym,
								synonyms: [],
							});
							return other ? `Taken by ${other.term}` : null;
						})();
	const submit = () => {
		if (!synonym || problem || add.isPending) return;
		add.mutate({ id: entry.id, synonym }, { onSuccess: () => setText("") });
	};
	return (
		<div className="space-y-1.5">
			<label htmlFor={`${id}-synonym`} className="text-xs text-muted">
				Synonyms
			</label>
			{entry.synonyms.length > 0 && (
				<ul
					aria-label="Synonyms"
					data-testid="glossary-synonym-chips"
					className="flex flex-wrap gap-1.5"
				>
					{entry.synonyms.map((s) => (
						<li
							key={s}
							className="flex items-center rounded-full border border-line-strong pl-2.5 font-mono text-xs text-ink-soft"
						>
							{s}
							<Tooltip content={`Remove ${s}`} describe={false}>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										aria-label={`Remove ${s}`}
										disabled={remove.isPending}
										onClick={() => remove.mutate({ id: entry.id, synonym: s })}
										className="flex h-10 w-10 items-center justify-center rounded-full text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
									>
										<XIcon size={12} aria-hidden />
									</button>
								)}
							</Tooltip>
						</li>
					))}
				</ul>
			)}
			<div className="flex gap-2">
				<input
					id={`${id}-synonym`}
					value={text}
					placeholder="Add a synonym"
					onChange={(e) => setText(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							submit();
						}
					}}
					aria-invalid={problem !== null || undefined}
					className={`${FIELD} h-10 flex-1 font-mono`}
				/>
				<Tooltip content="Add synonym" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Add synonym"
							disabled={!synonym || problem !== null || add.isPending}
							onClick={submit}
							className={`${SECONDARY} w-10 px-0`}
						>
							<PlusIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
			{problem && (
				<p data-testid="glossary-synonym-problem" className="text-sm text-bad">
					{problem}
				</p>
			)}
			<WriteFailed error={add.error ?? remove.error} />
		</div>
	);
}
