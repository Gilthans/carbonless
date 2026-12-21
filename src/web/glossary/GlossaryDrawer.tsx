import {
	BookIcon,
	ChevronLeftIcon,
	PencilIcon,
	TrashIcon,
	XIcon,
} from "@primer/octicons-react";
import { useEffect, useRef } from "react";
import { DrawerShell, useDrawerMode } from "../DrawerShell";
import { Tooltip } from "../Tooltip";
import { findEntry, useDeleteEntry, useGlossary, useGlossaryOn } from "./api";
import {
	backGlossary,
	closeGlossary,
	type GlossaryPane,
	goGlossary,
	replaceGlossary,
	useGlossaryHasBack,
	useGlossaryPane,
} from "./drawerStore";
import { AgentMark, closeGlossaryCard } from "./GlossaryCard";
import { AddPane } from "./panes/Add";
import { EditPane } from "./panes/Edit";
import { EntryPane } from "./panes/Entry";
import { ListPane } from "./panes/List";
import { ICON_BUTTON, WriteFailed } from "./panes/parts";
import { GlossaryUndoToast, offerUndo } from "./UndoToast";

/** Whether the glossary's drawer takes its width from the page (App narrows it). */
export function useGlossaryDrawerPush(): boolean {
	const open = useGlossaryPane() !== null;
	const on = useGlossaryOn();
	return useDrawerMode(open && on) === "push";
}

/**
 * The glossary panel (CAR-335), in the review conversation drawer's slot
 * (one at a time): the list with search, an entry, its editor, and "add
 * new term" from the Glossary action. Opened only by the reviewer (the
 * action, a card's ✎ or ⤢); Escape or Close closes it. Never outlives its
 * review. With it, the Undo toast of its deletes.
 */
export function GlossaryDrawer() {
	const pane = useGlossaryPane();
	const on = useGlossaryOn();
	useEffect(() => () => closeGlossary(), []);
	return (
		<>
			{pane && on && <Panel pane={pane} />}
			<GlossaryUndoToast />
		</>
	);
}

const title = (pane: GlossaryPane, term?: string) =>
	pane.kind === "entry" || pane.kind === "edit"
		? (term ?? "Glossary")
		: "Glossary";

function Panel(props: { pane: GlossaryPane }) {
	const { pane } = props;
	const panel = useRef<HTMLElement>(null);
	const glossary = useGlossary();
	const remove = useDeleteEntry();
	// The list is the root, unless it was opened over a pane (an entry's
	// book chip): then Back returns there.
	const hasBack = useGlossaryHasBack();
	const root = pane.kind === "list" && !hasBack;
	const entry =
		pane.kind === "entry" || pane.kind === "edit"
			? findEntry(glossary, pane.id)
			: undefined;
	// A card open over the page gives way; focus comes into the panel.
	useEffect(() => {
		closeGlossaryCard();
		if (!panel.current?.contains(document.activeElement)) {
			panel.current?.focus({ preventScroll: true });
		}
	}, []);
	// A new pane resets the error of the last one's delete.
	const reset = remove.reset;
	const paneKey = JSON.stringify(pane);
	// biome-ignore lint/correctness/useExhaustiveDependencies: on a pane change only.
	useEffect(() => {
		reset();
		// The control pressed went with the last pane: focus stays in the
		// panel (Escape still closes it), never drops to the page.
		const at = document.activeElement;
		if (!at || at === document.body) {
			panel.current?.focus({ preventScroll: true });
		}
	}, [paneKey]);
	const del = () => {
		if (!entry) return;
		remove.mutate(entry.id, {
			onSuccess: () => {
				offerUndo(entry);
				replaceGlossary({ kind: "list" });
			},
		});
	};
	return (
		<DrawerShell
			id="glossary"
			label="Glossary"
			testId="glossary-panel"
			panel={panel}
			edge="border-edge"
			onClose={closeGlossary}
		>
			<div className="flex h-14 shrink-0 items-center gap-1 border-b border-line bg-band pr-2 pl-2">
				{root ? (
					<span className="flex h-10 w-10 items-center justify-center text-ink-soft">
						<BookIcon size={18} aria-hidden />
					</span>
				) : (
					<Tooltip content="Back" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								aria-label="Back"
								onClick={backGlossary}
								className={ICON_BUTTON}
							>
								<ChevronLeftIcon size={18} aria-hidden />
							</button>
						)}
					</Tooltip>
				)}
				<h2
					data-testid="glossary-title"
					className={`min-w-0 truncate font-semibold text-ink ${entry ? "font-mono" : ""}`}
				>
					{title(pane, entry?.term)}
				</h2>
				{entry?.by === "ai" && <AgentMark />}
				<span className="ml-auto" />
				{pane.kind === "entry" && entry && (
					<>
						<Tooltip content="Edit" describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									aria-label="Edit"
									onClick={() => goGlossary({ kind: "edit", id: entry.id })}
									className={ICON_BUTTON}
								>
									<PencilIcon size={16} aria-hidden />
								</button>
							)}
						</Tooltip>
						<Tooltip content="Delete" describe={false}>
							{(trigger) => (
								<button
									type="button"
									{...trigger}
									aria-label="Delete"
									disabled={remove.isPending}
									onClick={del}
									className={ICON_BUTTON}
								>
									<TrashIcon size={16} aria-hidden />
								</button>
							)}
						</Tooltip>
					</>
				)}
				<Tooltip content="Close" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Close"
							onClick={closeGlossary}
							className={ICON_BUTTON}
						>
							<XIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
			<div
				data-testid="glossary-scroll"
				className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
			>
				<WriteFailed error={remove.error} />
				{pane.kind === "list" ? (
					<ListPane />
				) : pane.kind === "entry" ? (
					<EntryPane id={pane.id} already={pane.already} />
				) : pane.kind === "edit" ? (
					<EditPane id={pane.id} />
				) : (
					<AddPane key={pane.text} text={pane.text} />
				)}
			</div>
		</DrawerShell>
	);
}
