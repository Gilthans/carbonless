import { CheckIcon } from "@primer/octicons-react";
import { DRAWER_PUSH } from "../../DrawerShell";
import { useMedia } from "../../useMedia";
import { AlsoIn } from "../AlsoIn";
import { findEntry, useGlossary } from "../api";
import { closeGlossary, goGlossary } from "../drawerStore";
import { GlossaryText } from "../GlossaryText";
import { UsedInSection } from "../usedIn/UsedIn";
import { useGlossaryIndex } from "../useGlossaryIndex";
import { EntryBooks } from "./Books";
import { ReadFailed, SkeletonRows } from "./parts";

/**
 * One entry: its synonyms, its definition with links (a link moves the
 * pane, with back). The header (GlossaryDrawer) carries its term, ✨,
 * Edit and Delete.
 */
export function EntryPane(props: { id: string; already?: boolean }) {
	const { entries, hidden, isPending, isError } = useGlossary();
	const index = useGlossaryIndex();
	const beside = useMedia(DRAWER_PUSH);
	if (isPending) return <SkeletonRows label="Loading the glossary" rows={1} />;
	if (isError || !entries) return <ReadFailed />;
	// A clash's hidden entry opens too ("Also in" › Open).
	const entry = findEntry({ entries, hidden }, props.id);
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
					className="flex items-center gap-1.5 text-sm text-muted"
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
			<div data-testid="glossary-definition" className="text-sm text-ink-soft">
				<GlossaryText
					text={entry.definition}
					index={index}
					self={entry.id}
					onLink={(id) => goGlossary({ kind: "entry", id })}
					// A panel over the page (a phone, a narrow desktop) gives way to
					// the file; one beside it (DRAWER_PUSH) stays.
					onFile={() => {
						if (!beside) closeGlossary();
					}}
				/>
			</div>
			<EntryBooks entry={entry} openable />
			<AlsoIn
				entry={entry.id}
				hidden={hidden}
				index={index}
				onLink={(id) => goGlossary({ kind: "entry", id })}
				onOpen={(id) => goGlossary({ kind: "entry", id })}
			/>
			<UsedInSection id={entry.id} />
		</div>
	);
}
