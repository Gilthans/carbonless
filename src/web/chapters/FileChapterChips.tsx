/**
 * A file's chapters on its card's header (CAR-537, spec "A chapter's
 * page" and "All", mockups sections 1 and 7), in the since chips' slot.
 * On a chapter's page: the flask for a test, and for a cut file the
 * scissors with its other chapters' numbers. On All: the file's
 * chapters, Unplaced in the warning colour. In the since view (CAR-538,
 * with `since`): the chapters that hold something new in the file.
 *
 * A chip is a label (CAR-642: the strip and the list open chapters). With
 * a `move` (Advanced Features on, and the file can be moved here) every
 * chip opens "Move to another chapter" (MoveToChapter), and the file's
 * own chapter shows as a chip too where the card would show none (a
 * file whole in the page's chapter, a since page's card), so every file
 * has one to press.
 */
import { AlertIcon, BeakerIcon } from "@primer/octicons-react";
import type { Progress } from "../../shared/types";
import type { Unit } from "../files/unit";
import { ScissorsIcon } from "../ScissorsIcon";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { type ChipMove, MOVE_LABEL } from "./MoveToChapter";
import { type FilePart, type SplitModel, UNPLACED } from "./model";
import { chapterName, count, findChapter, progressWords, warns } from "./names";
import type { SinceModel, SincePart } from "./sinceModel";

const CHIP =
	"relative inline-flex h-5 min-w-5 items-center justify-center gap-1 rounded-full border px-1.5 text-[11px] leading-none whitespace-nowrap focus-visible:outline-2 focus-visible:outline-accent";
/** A chip that opens the list: a hover affordance and a phone's tap target. */
const PRESSABLE =
	"cursor-pointer hover:border-accent pointer-coarse:h-10 pointer-coarse:min-w-10";

export function FileChapterChips(props: {
	/** The file's index in the comparison. */
	index: number;
	/** The part the card shows on a chapter's page; null on All. */
	part: FilePart | null;
	model: SplitModel;
	/** The move the chips open; none: labels. */
	move?: ChipMove | null;
	unit?: Unit;
	/** The since view's model: All's chips name the chapters of what is new. */
	since?: SinceModel;
	/** A since page's card's part: its own chapter's chip, with a move only. */
	sincePart?: SincePart;
	/** "Ignore whitespace", as the strip words a chapter's progress. */
	ignoreWs?: boolean;
}) {
	const { part, model, since } = props;
	const move = props.move ?? null;
	const unit = props.unit ?? "lines";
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
		const label = `${name}, ${words}: ${count(lines)} ${lines === 1 ? "line" : "lines"} of this file`;
		const look = warn
			? "border-warn text-warn"
			: "border-agent-edge bg-agent text-agent-ink";
		const face = (
			<>
				{warn && <AlertIcon size={12} aria-hidden />}
				<span className="max-w-24 truncate tabular-nums">
					{chapter ? (chapter.number ?? chapter.title) : "Unplaced"}
				</span>
			</>
		);
		if (!move)
			return (
				<Tooltip key={id} content={tip} describe={false}>
					{(trigger) => (
						<span
							{...trigger}
							role="img"
							aria-label={label}
							data-testid="file-chapter-chip"
							data-chapter={id}
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
							tabIndex={0}
							className={`${CHIP} ${look}`}
						>
							{face}
						</span>
					)}
				</Tooltip>
			);
		const busy = move.pending && move.active === id;
		return (
			<Tooltip key={id} content={`${tip} · ${MOVE_LABEL}`} describe={false}>
				{(trigger) => (
					<button
						type="button"
						{...trigger}
						aria-label={`${label} · ${MOVE_LABEL}`}
						aria-haspopup="dialog"
						aria-expanded={move.open && move.active === id}
						aria-busy={busy || undefined}
						data-testid="file-chapter-chip"
						data-chapter={id}
						data-move-chapter={move.owner}
						onClick={(event) => move.toggle(id, event.currentTarget)}
						className={`${CHIP} ${PRESSABLE} ${look}`}
					>
						{/* The spinner over the chip's face: nothing moves. */}
						<span
							className={`inline-flex items-center gap-1 ${busy ? "invisible" : ""}`}
						>
							{face}
						</span>
						{busy && (
							<span className="absolute inset-0 flex items-center justify-center">
								<Spinner label="Moving" size={12} />
							</span>
						)}
					</button>
				)}
			</Tooltip>
		);
	};

	if (props.sincePart) {
		const p = props.sincePart;
		if (!move) return null;
		const lines = p.units.reduce((n, u) => n + u.lines, 0);
		return (
			<span
				data-testid="file-chapter-chips"
				className="flex items-center gap-1"
			>
				{chip(p.chapter, lines, ownTip(model, p.chapter))}
			</span>
		);
	}
	if (part) {
		// The file's own chapter: a chip only where it opens the move.
		const own = move && part.entire;
		if (!part.test && part.entire && !own) return null;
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
				{own && chip(part.chapter, part.lines, ownTip(model, part.chapter))}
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

/** The own chip's words: where the file is. */
function ownTip(model: SplitModel, id: string): string {
	return id === UNPLACED
		? "In no chapter"
		: chapterName(findChapter(model, id) ?? null);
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
