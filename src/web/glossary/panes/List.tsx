import { SearchIcon } from "@primer/octicons-react";
import { useState } from "react";
import { type GlossaryEntry, normalizeTerm } from "../../../shared/glossary";
import { SkullGlyph } from "../../brand/Calavera";
import { useGlossary } from "../api";
import { goGlossary } from "../drawerStore";
import { AgentMark } from "../GlossaryCard";
import { FirstLine, ReadFailed, SkeletonRows } from "./parts";

/** Whether `entry`'s term or a synonym holds `query`, both normalized as matching does. */
export function entryMatches(entry: GlossaryEntry, query: string): boolean {
	const q = normalizeTerm(query);
	if (!q) return true;
	return [entry.term, ...entry.synonyms].some((name) =>
		normalizeTerm(name).includes(q),
	);
}

/**
 * Every entry, A–Z: term, synonyms, the definition's first line, ✨ for
 * the agent's; a search box filters by term and synonym. Skeleton rows
 * while loading; the empty state only once the answer says empty.
 */
export function ListPane() {
	const { entries, isPending, isError } = useGlossary();
	const [query, setQuery] = useState("");
	const shown = entries?.filter((e) => entryMatches(e, query));
	return (
		<div className="space-y-3">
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
			) : isError || !entries ? (
				<ReadFailed />
			) : entries.length === 0 ? (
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
								<span className="flex items-center gap-1">
									<span className="min-w-0 truncate font-mono text-sm font-semibold text-ink">
										{entry.term}
									</span>
									{entry.by === "ai" && <AgentMark small />}
									{entry.synonyms.length > 0 && (
										<span className="min-w-0 truncate font-mono text-xs text-muted">
											{entry.synonyms.join(", ")}
										</span>
									)}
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
