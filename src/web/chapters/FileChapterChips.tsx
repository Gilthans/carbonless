/**
 * A file's chapters on its card's header (CAR-537, spec "A chapter's
 * page" and "All", mockups sections 1 and 7), in the since chips' slot.
 * On a chapter's page: the flask for a test, and for a cut file the
 * scissors with its other chapters' numbers, each opening that chapter.
 * On All: the file's chapters, Unplaced in the warning colour, each
 * opening it. In the since view (CAR-538, with `since`): the chapters
 * that hold something new in the file, each opening its since page.
 */
import { AlertIcon, BeakerIcon } from "@primer/octicons-react";
import type { Progress } from "../../shared/types";
import type { Unit } from "../files/unit";
import { ScissorsIcon } from "../ScissorsIcon";
import { Tooltip } from "../Tooltip";
import { type FilePart, type SplitModel, UNPLACED } from "./model";
import { chapterName, count, findChapter, progressWords, warns } from "./names";
import type { SinceModel } from "./sinceModel";

const CHIP =
	"inline-flex h-5 min-w-5 items-center justify-center gap-1 rounded-full border px-1.5 text-[11px] leading-none whitespace-nowrap hover:border-accent focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:h-10 pointer-coarse:min-w-10";

export function FileChapterChips(props: {
	/** The file's index in the comparison. */
	index: number;
	/** The part the card shows on a chapter's page; null on All. */
	part: FilePart | null;
	model: SplitModel;
	/** A page, and the section to scroll to when the chapter is a subchapter. */
	onPage: (page: string, section?: string) => void;
	unit?: Unit;
	/** The since view's model: All's chips name the chapters of what is new. */
	since?: SinceModel;
	/** "Ignore whitespace", as the strip words a chapter's progress. */
	ignoreWs?: boolean;
}) {
	const { part, model, since } = props;
	const unit = props.unit ?? "lines";
	const open = (id: string) => {
		const page = model.pageOf(id);
		if (page === undefined) return;
		props.onPage(page, page === id ? undefined : id);
	};
	const chip = (id: string, lines: number, tip: string) => {
		const chapter = id === UNPLACED ? null : (findChapter(model, id) ?? null);
		if (id !== UNPLACED && !chapter) return null;
		const name = chapterName(chapter);
		const words = progressWords(
			since
				? since.progress(id, unit, props.ignoreWs === true)
				: progressOf(model, id),
			unit,
		);
		const warn = warns(id);
		return (
			<Tooltip key={id} content={tip} describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-label={`${name}, ${words}: ${count(lines)} ${lines === 1 ? "line" : "lines"} of this file`}
						data-testid="file-chapter-chip"
						data-chapter={id}
						onClick={() => open(id)}
						className={`${CHIP} ${warn ? "border-warn text-warn" : "border-agent-edge bg-agent text-agent-ink"}`}
					>
						{warn && <AlertIcon size={12} aria-hidden />}
						<span className="max-w-24 truncate tabular-nums">
							{chapter ? (chapter.number ?? chapter.title) : "Unplaced"}
						</span>
					</button>
				)}
			</Tooltip>
		);
	};

	if (part) {
		if (!part.test && part.entire) return null;
		return (
			<span
				data-testid="file-chapter-chips"
				className="flex items-center gap-1"
			>
				{part.test && (
					<Tooltip content="A test" describe={false}>
						{(trigger) => (
							<span
								{...trigger}
								role="img"
								aria-label="A test"
								data-testid="file-chapter-test"
								// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
								tabIndex={0}
								className="inline-flex h-5 items-center rounded-sm text-muted focus-visible:outline-2 focus-visible:outline-accent"
							>
								<BeakerIcon size={14} aria-hidden />
							</span>
						)}
					</Tooltip>
				)}
				{!part.entire && (
					<span
						data-testid="file-chapter-cut"
						className="inline-flex items-center gap-1 text-muted"
					>
						<Tooltip content={restIn(model, part)} describe={false}>
							{(trigger) => (
								<span
									{...trigger}
									role="img"
									aria-label={`Cut: ${restIn(model, part)}`}
									data-testid="file-chapter-scissors"
									// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
									tabIndex={0}
									className="inline-flex rounded-sm focus-visible:outline-2 focus-visible:outline-accent"
								>
									<ScissorsIcon />
								</span>
							)}
						</Tooltip>
						{part.others.map((o) =>
							chip(
								o.chapter,
								o.lines,
								`The rest of this file is in ${chapterName(o.chapter === UNPLACED ? null : (findChapter(model, o.chapter) ?? null))}`,
							),
						)}
					</span>
				)}
			</span>
		);
	}
	const parts = since
		? since
				.partsOf(props.index)
				.filter((p) => p.units.length > 0)
				.map((p) => ({
					chapter: p.chapter,
					lines: p.units.reduce((n, u) => n + u.lines, 0),
				}))
		: model.partsOf(props.index);
	if (parts.length === 0) return null;
	return (
		<span data-testid="file-chapter-chips" className="flex items-center gap-1">
			{parts.map((p) =>
				chip(
					p.chapter,
					p.lines,
					p.chapter === UNPLACED
						? "In no chapter"
						: chapterName(findChapter(model, p.chapter) ?? null),
				),
			)}
		</span>
	);
}

/** The scissors' words (mockups): "The rest of this file is in 2.1", or "in 2 and Unplaced". */
function restIn(model: SplitModel, part: Pick<FilePart, "others">): string {
	const labels = part.others.map((o) => {
		if (o.chapter === UNPLACED) return "Unplaced";
		const chapter = findChapter(model, o.chapter);
		return chapter ? (chapter.number ?? chapter.title) : null;
	});
	const named = labels.filter((l): l is string => l !== null);
	const list =
		named.length > 1
			? `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`
			: (named[0] ?? "another chapter");
	return `The rest of this file is in ${list}`;
}

/** A chapter's progress: a top chapter's, a subchapter's section's, Unplaced's. */
function progressOf(model: SplitModel, id: string): Progress {
	if (id === UNPLACED && model.unplaced) return model.unplaced.progress;
	for (const c of model.chapters) {
		if (c.chapter.id === id) return c.progress;
		const s = c.sections.find((x) => x.id === id);
		if (s) return s.progress;
	}
	return model.all;
}
