/**
 * The chapter list (CAR-537, spec "The chip", mockups section 2): All,
 * every chapter with its progress, and the sections of the page shown, a
 * dot on the one on screen. A popover under what opened it (the chip or
 * the strip's list button; its parent places it) on desktop, a bottom
 * sheet on a phone (the pattern of Settings.tsx). Mounted while open:
 * Escape, a click outside (the backdrop on a phone) or a pick closes it.
 */
import {
	AlertIcon,
	CheckIcon,
	DotFillIcon,
	FileDirectoryIcon,
	ToolsIcon,
} from "@primer/octicons-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Progress } from "../../shared/types";
import { Meter } from "../files/ProgressBar";
import {
	clustersLeft,
	pageCounts,
	pagePercent,
	type Unit,
} from "../files/unit";
import { TooltipLayer } from "../Tooltip";
import { NOT_PHONE, useMedia } from "../useMedia";
import { pageSections, type SplitModel, UNPLACED } from "./model";
import {
	chapterName,
	count,
	finished,
	type PageItem,
	pageItems,
	progressWords,
	warns,
} from "./names";
import type { Look } from "./Strip";

const ROW =
	"flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent aria-[current=page]:bg-overlay disabled:cursor-default disabled:hover:bg-transparent";

export function ChapterList(props: {
	model: SplitModel;
	/** The page shown: a top-level chapter's id, UNPLACED, or null for All. */
	page: string | null;
	/** The section on screen (its chapter's id), for the dot. */
	here: string | null;
	unit: Unit;
	/** A page, and the section to scroll to when a section was picked. */
	onPage: (page: string | null, section?: string) => void;
	onClose: () => void;
	/**
	 * The since view (CAR-538): the rows as the strip has them (sinceRows:
	 * what is new in each, nothing new, emptied, failed), All's progress,
	 * and a subchapter's progress and look as the strip's (sinceSectionLook).
	 */
	since?: {
		rows: readonly { item: PageItem; look: Look }[];
		all: Progress;
		sectionOf: (section: { id: string; chapter: PageItem["chapter"] }) => {
			progress: Progress;
			look: Look;
		};
	};
}) {
	const { model, page, unit, since } = props;
	const phone = !useMedia(NOT_PHONE);
	const dialog = useRef<HTMLDialogElement>(null);
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const close = useRef(props.onClose);
	close.current = props.onClose;

	// What had focus when it opened (the chip or the strip's list button)
	// gets it back when it closes, however it closes (as Settings does).
	useEffect(() => {
		const opener =
			document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		return () => {
			if (opener?.isConnected) opener.focus({ preventScroll: true });
		};
	}, []);

	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		if (phone && typeof d.showModal === "function") d.showModal();
		else if (typeof d.show === "function") d.show();
		else d.setAttribute("open", "");
		(
			d.querySelector<HTMLElement>("[aria-current=page]") ??
			d.querySelector<HTMLElement>("ul button")
		)?.focus({ preventScroll: true });
		return () => {
			if (d.open && typeof d.close === "function") d.close();
		};
	}, [phone]);

	// The popover closes on a click or focus outside it (but on the chip
	// and the strip's list button, which toggle it themselves) and on
	// Escape from anywhere. The sheet is
	// modal: its own Escape, backdrop and Close.
	useEffect(() => {
		if (phone) return;
		const outside = (event: Event) => {
			const target = event.target as Element | null;
			if (dialog.current?.contains(target)) return;
			if (target?.closest?.("[data-chapter-chip], [data-chapter-list-opener]"))
				return;
			close.current();
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			close.current();
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		document.addEventListener("keydown", onEscape);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("keydown", onEscape);
		};
	}, [phone]);

	const pick = (to: string | null, section?: string) => {
		props.onPage(to, section);
		props.onClose();
	};
	const sections = page ? pageSections(model, page) : [];
	// The page's subchapters: its own rows' section is the chapter's row.
	const subs = sections.filter((s) => s.id !== page && s.chapter);

	return (
		<dialog
			ref={(el) => {
				dialog.current = el;
				setLayer(el);
			}}
			aria-label="Chapters"
			aria-modal={phone || undefined}
			data-testid="chapter-list"
			data-layout={phone ? "sheet" : "popover"}
			onCancel={(event) => {
				event.preventDefault();
				props.onClose();
			}}
			onKeyDown={(event) => {
				if (phone && event.key === "Escape") {
					event.preventDefault();
					props.onClose();
				}
			}}
			onClick={(event) => {
				// A click on the sheet's backdrop lands on the dialog itself.
				if (phone && event.target === dialog.current) props.onClose();
			}}
			className={
				phone
					? "m-0 mt-auto max-h-[85dvh] w-full max-w-none overflow-y-auto rounded-t-2xl border-t border-edge bg-surface p-0 text-ink shadow-sheet backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px]"
					: "absolute top-full left-0 z-40 m-0 mt-1 max-h-[70vh] w-[min(26rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-edge bg-surface p-0 text-ink shadow-float"
			}
		>
			{/* No heading (mockups 407 and 410): the dialog is named by its
			    label. The sheet has the mockup's grab handle; its Close is
			    there for the keyboard and screen readers, seen on focus. */}
			{phone && (
				<div className="relative flex justify-center pt-2">
					<span aria-hidden className="h-1 w-10 rounded-full bg-line-strong" />
					<button
						type="button"
						onClick={props.onClose}
						className="sr-only rounded-md bg-surface px-3 text-sm font-medium focus:not-sr-only focus:absolute focus:top-1 focus:right-1 focus:h-10 focus-visible:outline-2 focus-visible:outline-accent"
					>
						Close
					</button>
				</div>
			)}
			<TooltipLayer.Provider value={layer}>
				<ul className={phone ? "px-2 pt-2 pb-6" : "p-2"}>
					<li>
						<Row
							name={`All, ${progressWords(since?.all ?? model.all, unit)}`}
							current={page === null}
							progress={since?.all ?? model.all}
							unit={unit}
							onClick={() => pick(null)}
							lead={<FileDirectoryIcon size={14} aria-hidden />}
							percent
						>
							All
						</Row>
					</li>
					{(
						since?.rows ??
						pageItems(model).map((item) => ({ item, look: undefined }))
					).map(({ item, look }) => {
						const unplaced = item.id === UNPLACED;
						const done = look ? look.done : finished(item.progress);
						const name = look
							? look.name
							: unplaced
								? `Unplaced, ${item.lines > 0 ? `${count(item.lines)} lines, ` : ""}${progressWords(item.progress, unit)}`
								: `${chapterName(item.chapter)}, ${progressWords(item.progress, unit)}`;
						return (
							<li key={item.id}>
								<Row
									name={name}
									current={page === item.id}
									progress={item.progress}
									unit={unit}
									onClick={() => pick(item.id)}
									warn={warns(item.id)}
									percent={page === item.id && !look?.dim && !look?.failed}
									quiet={look?.dim || look?.failed}
									struck={look?.struck}
									dim={look?.dim}
									lead={
										done ? (
											<CheckIcon size={14} aria-hidden className="text-ok" />
										) : look?.failed ? (
											<AlertIcon size={14} aria-hidden className="text-bad" />
										) : unplaced ? (
											<AlertIcon size={14} aria-hidden />
										) : item.chapter?.housekeeping ? (
											<ToolsIcon size={14} aria-hidden />
										) : undefined
									}
									number={item.chapter?.number}
								>
									{item.chapter?.title ?? "Unplaced"}
								</Row>
								{page === item.id && subs.length > 0 && (
									<ul className="pl-4" data-testid="chapter-list-sections">
										{subs.map((s) => {
											const row = since?.sectionOf(s);
											const look = row?.look;
											const progress = row?.progress ?? s.progress;
											const here = props.here === s.id;
											return (
												<li key={s.id}>
													<Row
														name={`${look ? look.name : `${chapterName(s.chapter)}, ${progressWords(progress, unit)}`}${here ? ", on screen" : ""}`}
														current={false}
														progress={progress}
														unit={unit}
														onClick={() => pick(item.id, s.id)}
														quiet={look?.dim || look?.failed}
														struck={look?.struck}
														dim={look?.dim}
														lead={
															here ? (
																<DotFillIcon
																	size={12}
																	aria-hidden
																	className="text-accent"
																	data-testid="chapter-list-here"
																/>
															) : look?.failed ? (
																<AlertIcon
																	size={14}
																	aria-hidden
																	className="text-bad"
																/>
															) : undefined
														}
														number={s.chapter?.number}
													>
														{s.chapter?.title}
													</Row>
												</li>
											);
										})}
									</ul>
								)}
							</li>
						);
					})}
				</ul>
			</TooltipLayer.Provider>
		</dialog>
	);
}

/** A row of the list (the move picker's too, MoveToChapter). */
export function Row(props: {
	name: string;
	current: boolean;
	progress: Progress;
	unit: Unit;
	onClick: () => void;
	lead?: ReactNode;
	number?: string;
	warn?: boolean;
	percent?: boolean;
	/** Nothing to read here, or it couldn't be read (the since view): dimmed or not, never a meter. */
	quiet?: boolean;
	/** The push emptied it: its title struck. */
	struck?: boolean;
	/** Nothing to read: dimmed. */
	dim?: boolean;
	/** Can't be picked (the move picker: where the lines are, or a move out). */
	disabled?: boolean;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-label={props.name}
			aria-current={props.current ? "page" : undefined}
			disabled={props.disabled}
			onClick={props.onClick}
			data-dim={props.dim || undefined}
			className={`${ROW} ${props.warn ? "text-warn" : ""} ${props.dim ? "opacity-50" : ""}`}
		>
			<span className="flex w-4 shrink-0 justify-center">{props.lead}</span>
			{props.number && (
				<span className="shrink-0 font-semibold tabular-nums">
					{props.number}
				</span>
			)}
			<span
				data-testid="chapter-list-title"
				className={`line-clamp-2 min-w-0 flex-1 break-words ${props.struck ? "line-through" : ""}`}
			>
				{props.children}
			</span>
			{props.percent && (
				<span className="shrink-0 text-xs text-muted tabular-nums">
					{pagePercent(props.progress, props.unit)}%
				</span>
			)}
			{props.quiet ? (
				<span aria-hidden className="h-1 w-16 shrink-0" />
			) : (
				<Meter
					counts={pageCounts(props.progress, props.unit)}
					incomplete={clustersLeft(props.progress) > 0}
					className="h-1 w-16 shrink-0"
				/>
			)}
		</button>
	);
}
