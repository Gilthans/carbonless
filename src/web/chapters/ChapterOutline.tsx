/**
 * A chapter page's outline (CAR-537, spec "A chapter's page", mockups
 * section 1): its sections and their files in reading order, each file
 * with its lines in this chapter, the flask for a test, the scissors for a
 * cut file and its state. It takes the folders' place in the left panel
 * and in the phone's Files sheet. A file's row opens its card.
 */
import { BeakerIcon, CheckIcon } from "@primer/octicons-react";
import { reviewProgress } from "../../shared/progress";
import type { CardId } from "../files/cards";
import { Meter } from "../files/ProgressBar";
import { clustersLeft, pageCounts, type Unit } from "../files/unit";
import { ScissorsIcon } from "../ScissorsIcon";
import type { FilePart, Section } from "./model";
import { chapterName, count, finished, progressWords } from "./names";

/** A part's card id, as pageCards names it: its section's id and its file's index. */
const outlineCard = (section: string, index: number): CardId =>
	`${section}:${index}` as CardId;

export function ChapterOutline(props: {
	/** The page's sections, in order (pageSections). */
	sections: readonly Section[];
	/** The open card. */
	current: CardId | undefined;
	unit: Unit;
	onPick: (card: CardId) => void;
}) {
	const { sections, unit } = props;
	return (
		<nav aria-label="Chapter outline" data-testid="chapter-outline">
			{sections.map((s) => (
				<div key={s.id} className="mb-2">
					<div
						data-testid="chapter-outline-section"
						className="flex min-h-8 items-center gap-2 px-2 text-xs font-semibold text-label"
					>
						{s.chapter?.number && (
							<span className="tabular-nums">{s.chapter.number}</span>
						)}
						<span
							className="min-w-0 flex-1 truncate"
							title={chapterName(s.chapter)}
						>
							{s.chapter ? s.chapter.title : "Unplaced"}
						</span>
						<Meter
							counts={pageCounts(s.progress, unit)}
							incomplete={clustersLeft(s.progress) > 0}
							className="h-1 w-10 shrink-0"
						/>
					</div>
					<ul>
						{s.parts.map((part) => {
							const id = outlineCard(s.id, part.index);
							return (
								<li key={id}>
									<FileRow
										part={part}
										current={props.current === id}
										unit={unit}
										onClick={() => props.onPick(id)}
									/>
								</li>
							);
						})}
					</ul>
				</div>
			))}
		</nav>
	);
}

function FileRow(props: {
	part: FilePart;
	current: boolean;
	unit: Unit;
	onClick: () => void;
}) {
	const { part, unit } = props;
	const path = part.counted.path;
	const base = path.slice(path.lastIndexOf("/") + 1);
	const progress = reviewProgress([part.counted]);
	const done = finished(progress);
	const words = progressWords(progress, unit);
	const name = `${path}, ${count(part.lines)} ${part.lines === 1 ? "line" : "lines"} here${part.test ? ", a test" : ""}${part.entire ? "" : ", cut"}, ${words}`;
	return (
		<button
			type="button"
			aria-label={name}
			aria-current={props.current ? "true" : undefined}
			title={path}
			onClick={props.onClick}
			data-testid="chapter-outline-file"
			className="flex min-h-10 w-full items-center gap-1 rounded-md px-2 text-left text-sm text-ink-soft hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent aria-[current=true]:bg-overlay aria-[current=true]:text-ink pointer-fine:min-h-8"
		>
			<span className="flex w-4 shrink-0 justify-center">
				{done && <CheckIcon size={14} aria-hidden className="text-ok" />}
			</span>
			<span className="min-w-0 flex-1 truncate">{base}</span>
			{part.test && <BeakerIcon size={14} aria-hidden className="shrink-0" />}
			{!part.entire && <ScissorsIcon className="shrink-0" />}
			<span className="shrink-0 text-xs text-muted tabular-nums">
				{count(part.lines)}
			</span>
			<Meter
				counts={pageCounts(progress, unit)}
				incomplete={clustersLeft(progress) > 0}
				className="h-1 w-8 shrink-0"
			/>
		</button>
	);
}
