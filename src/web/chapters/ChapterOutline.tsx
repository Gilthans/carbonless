/**
 * A chapter page's outline (CAR-537, spec "A chapter's page", mockups
 * section 1): its sections and their files in reading order. A section's
 * row has a chevron that folds its files (kept as the tree keeps a
 * folder's: useFolds), its +added and −removed and its meter; a file's
 * row, drawn as the tree's, its kind of change, its name, the flask for a
 * test, the scissors for a cut file, its +/− in this chapter and its
 * meter. It takes the folders' place in the left panel and in the phone's
 * Files sheet. A file's row opens its card. Folding hides rows of the
 * outline only: it marks nothing and drops nothing from the page.
 */
import {
	BeakerIcon,
	CheckIcon,
	ChevronDownIcon,
	ChevronRightIcon,
} from "@primer/octicons-react";
import type { ReactNode } from "react";
import { reviewProgress } from "../../shared/progress";
import type { CardId } from "../files/cards";
import { ChangeKindIcon } from "../files/changeKind";
import { useFolds } from "../files/folderFold";
import { Meter } from "../files/ProgressBar";
import { ChangeCount } from "../files/status";
import { clustersLeft, pageCounts, type Unit } from "../files/unit";
import { ScissorsIcon } from "../ScissorsIcon";
import { Tooltip } from "../Tooltip";
import type { FilePart, Section } from "./model";
import { chapterName, count, finished, progressWords } from "./names";
import { partCard } from "./pageCards";

const NO_FILES: [] = [];

export function ChapterOutline(props: {
	/** The page's sections, in order (pageSections). */
	sections: readonly Section[];
	/** The open card. */
	current: CardId | undefined;
	unit: Unit;
	onPick: (card: CardId) => void;
	/** Where the folded sections are remembered (as the tree's foldsKey); none: for this view only. */
	foldKey?: string | null;
}) {
	const { sections, unit } = props;
	const folds = useFolds(props.foldKey ?? null, NO_FILES);
	return (
		<nav aria-label="Chapter outline" data-testid="chapter-outline">
			{sections.map((s) => {
				const folded = folds.folded.has(s.id);
				const Chevron = folded ? ChevronRightIcon : ChevronDownIcon;
				const added = s.parts.reduce((t, p) => t + p.added, 0);
				const removed = s.parts.reduce((t, p) => t + p.removed, 0);
				return (
					<div key={s.id} className="mb-2">
						<button
							type="button"
							aria-expanded={!folded}
							aria-label={`${chapterName(s.chapter)}, ${progressWords(s.progress, unit)}`}
							onClick={() => folds.toggle(s.id)}
							data-testid="chapter-outline-section"
							title={chapterName(s.chapter)}
							className="flex min-h-10 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs font-semibold text-label hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent pointer-fine:min-h-8"
						>
							<Chevron
								size={16}
								aria-hidden
								className="w-4 shrink-0 text-faint"
							/>
							{s.chapter?.number && (
								<span className="tabular-nums">{s.chapter.number}</span>
							)}
							<span className="min-w-0 flex-1 truncate">
								{s.chapter ? s.chapter.title : "Unplaced"}
							</span>
							<ChangeCount file={{ additions: added, deletions: removed }} />
							<Meter
								counts={pageCounts(s.progress, unit)}
								incomplete={clustersLeft(s.progress) > 0}
								className="h-1 w-10 shrink-0"
							/>
						</button>
						{!folded && (
							<ul>
								{s.parts.map((part) => {
									const id = partCard(s.id, part.index);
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
						)}
					</div>
				);
			})}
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
			<ChangeKindIcon file={part.counted} />
			<span className="min-w-0 flex-1 truncate font-mono text-[0.8125rem]">
				{base}
			</span>
			{part.test && (
				<RowIcon tip="A test" testId="chapter-outline-test">
					<BeakerIcon size={14} aria-hidden />
				</RowIcon>
			)}
			{!part.entire && (
				<RowIcon
					tip="Cut: the rest of this file is in another chapter"
					testId="chapter-outline-cut"
				>
					<ScissorsIcon />
				</RowIcon>
			)}
			<ChangeCount file={{ additions: part.added, deletions: part.removed }} />
			<Meter
				counts={pageCounts(progress, unit)}
				incomplete={clustersLeft(progress) > 0}
				className="h-1 w-8 shrink-0"
			/>
		</button>
	);
}

/**
 * An icon in a file's row: a tooltip on hover. The row is the control, and
 * its name already says it ("a test", "cut"), so the icon takes no focus.
 */
function RowIcon(props: { tip: string; testId: string; children: ReactNode }) {
	return (
		<Tooltip content={props.tip} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="img"
					aria-label={props.tip}
					data-testid={props.testId}
					className="inline-flex shrink-0 items-center"
				>
					{props.children}
				</span>
			)}
		</Tooltip>
	);
}
