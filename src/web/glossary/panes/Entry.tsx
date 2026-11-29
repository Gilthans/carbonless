import { CheckIcon } from "@primer/octicons-react";
import { useGlossary } from "../api";
import { goGlossary } from "../drawerStore";
import { GlossaryText } from "../GlossaryText";
import { useGlossaryIndex } from "../useGlossaryIndex";
import { ReadFailed, SkeletonRows } from "./parts";

/**
 * One entry: its synonyms, its definition with links (a link moves the
 * pane, with back). The header (GlossaryDrawer) carries its term, ✨,
 * Edit and Delete.
 */
export function EntryPane(props: { id: string; already?: boolean }) {
	const { entries, isPending, isError, refetch } = useGlossary();
	const index = useGlossaryIndex();
	if (isPending) return <SkeletonRows label="Loading the glossary" rows={1} />;
	if (isError || !entries) return <ReadFailed onRetry={refetch} />;
	const entry = entries.find((e) => e.id === props.id);
	if (!entry) {
		return (
			<p data-testid="glossary-entry-gone" className="text-sm text-muted">
				Not in the glossary
			</p>
		);
	}
	return (
		<div
			data-testid="glossary-entry"
			data-entry={entry.id}
			className="space-y-3"
		>
			{props.already && (
				<p
					data-testid="glossary-already"
					className="flex items-center gap-1.5 text-sm text-ok"
				>
					<CheckIcon size={16} aria-hidden />
					Already defined
				</p>
			)}
			{entry.synonyms.length > 0 && (
				<ul
					aria-label="Synonyms"
					data-testid="glossary-synonyms"
					className="flex flex-wrap gap-1.5"
				>
					{entry.synonyms.map((s) => (
						<li
							key={s}
							className="rounded-full border border-line-strong px-2.5 py-0.5 font-mono text-xs text-ink-soft"
						>
							{s}
						</li>
					))}
				</ul>
			)}
			<p data-testid="glossary-definition" className="text-sm text-ink-soft">
				<GlossaryText
					text={entry.definition}
					index={index}
					self={entry.id}
					onLink={(id) => goGlossary({ kind: "entry", id })}
				/>
			</p>
		</div>
	);
}
