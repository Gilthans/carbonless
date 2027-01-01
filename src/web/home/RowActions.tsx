import {
	BellIcon,
	CalendarIcon,
	ClockIcon,
	KebabHorizontalIcon,
	NoteIcon,
	PeopleIcon,
	ZapIcon,
} from "@primer/octicons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { type PrAttention, sameLogin } from "../../shared/attention";
import type { AnnotationOp, HomeRow } from "../../shared/home";
import { PassTo } from "../attention/PassTo";
import { FiligreeLabel } from "../brand/Filigree";
import { Tooltip } from "../Tooltip";
import { ErrorMessage } from "../ui";
import { useMedia } from "../useMedia";
import { postAnnotation, repoKey, setRow } from "./homeApi";
import { minPick, pickedDate, snoozePresets } from "./snooze";

const repoOf = (row: HomeRow) => `${row.owner}/${row.repo}`;

type Panel = "snooze" | "note" | "pass";

const PANELS: { id: Panel; label: string; icon: ReactNode }[] = [
	{ id: "pass", label: "Pass to…", icon: <PeopleIcon aria-hidden /> },
	{ id: "snooze", label: "Snooze", icon: <ClockIcon aria-hidden /> },
	{ id: "note", label: "Note", icon: <NoteIcon aria-hidden /> },
];

/**
 * A row after Pass to… answered: its new set, and its section as the set
 * puts it (Your turn while the viewer holds it, else its role's), until
 * the repo's next read says.
 */
function passedRow(
	row: HomeRow,
	attention: PrAttention,
	viewer: string,
): HomeRow {
	const holds = attention.holders.some(
		(h) => !h.team && sameLogin(h.login, viewer),
	);
	const section =
		row.state === "OPEN" && holds
			? "turn"
			: row.section === "turn"
				? sameLogin(row.author.login, viewer)
					? "mine"
					: "reviewing"
				: row.section;
	return { ...row, attention, section };
}

const itemClass =
	"flex min-h-10 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-ink hover:bg-pressed focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";
const fieldClass =
	"h-10 w-full min-w-0 rounded-md border border-line-strong bg-code px-2.5 text-sm text-ink placeholder:text-faint focus-visible:outline-2 focus-visible:outline-accent";
const smallButton =
	"h-10 rounded-md px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-accent";

/** The snooze choices: a row's, and the review Overview's Snooze. */
export function SnoozePanel(props: { onPick: (op: AnnotationOp) => void }) {
	const [wake, setWake] = useState(true);
	const [picking, setPicking] = useState(false);
	const [date, setDate] = useState("");
	const presets = snoozePresets(new Date());
	const pick = (until: Date) =>
		props.onPick({
			op: "snooze",
			until: until.toISOString(),
			wakeOnActivity: wake,
		});
	const picked = pickedDate(date, new Date());
	const min = minPick(new Date());
	return (
		<div className="space-y-0.5">
			{presets.map((p) => (
				<button
					key={p.label}
					type="button"
					className={itemClass}
					onClick={() => pick(p.until)}
				>
					<ClockIcon aria-hidden className="text-muted" />
					{p.label}
					<span className="ml-auto text-xs text-muted">{p.hint}</span>
				</button>
			))}
			{picking ? (
				<form
					className="flex items-center gap-1.5 px-1 py-0.5"
					onSubmit={(e) => {
						e.preventDefault();
						if (picked) pick(picked);
					}}
				>
					<input
						type="date"
						aria-label="Snooze until"
						min={min}
						value={date}
						onChange={(e) => setDate(e.target.value)}
						className={fieldClass}
						// biome-ignore lint/a11y/noAutofocus: opened to pick a date.
						autoFocus
					/>
					<button
						type="submit"
						aria-label="Snooze to this date"
						disabled={!picked}
						className={`${smallButton} bg-accent text-canvas disabled:opacity-50`}
					>
						OK
					</button>
				</form>
			) : (
				<button
					type="button"
					className={itemClass}
					onClick={() => setPicking(true)}
				>
					<CalendarIcon aria-hidden className="text-muted" />
					Pick a date…
				</button>
			)}
			<div className="mx-1.5 my-1 h-px bg-edge" />
			<button
				type="button"
				role="switch"
				aria-checked={wake}
				onClick={() => setWake((w) => !w)}
				className={itemClass}
			>
				<ZapIcon aria-hidden className="text-muted" />
				Wake on activity too
				<span
					aria-hidden
					className={`relative ml-auto h-5 w-9 shrink-0 rounded-full border ${
						wake ? "border-accent bg-accent" : "border-line-strong bg-pressed"
					}`}
				>
					<span
						className={`absolute top-0.5 h-3.5 w-3.5 rounded-full ${
							wake ? "left-[1.125rem] bg-canvas" : "left-0.5 bg-muted"
						}`}
					/>
				</span>
			</button>
		</div>
	);
}

function NotePanel(props: {
	note: string;
	onPick: (op: AnnotationOp) => void;
}) {
	const [text, setText] = useState(props.note);
	return (
		<form
			className="space-y-1.5 p-1"
			onSubmit={(e) => {
				e.preventDefault();
				props.onPick({ op: "note", text: text.trim() });
			}}
		>
			<textarea
				aria-label="Your note"
				value={text}
				maxLength={500}
				onChange={(e) => setText(e.target.value)}
				rows={3}
				className="block w-full resize-none rounded-md border border-line-strong bg-code px-2.5 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-accent"
				// biome-ignore lint/a11y/noAutofocus: opened to write the note.
				autoFocus
			/>
			<div className="flex justify-end gap-1.5">
				<button
					type="button"
					onClick={() => props.onPick({ op: "note", text: "" })}
					className={`${smallButton} border border-edge text-ink-soft hover:bg-pressed`}
				>
					Clear
				</button>
				<button
					type="submit"
					className={`${smallButton} cta font-semibold text-ink hover:brightness-110`}
				>
					Save
				</button>
			</div>
		</form>
	);
}

/**
 * A row's snooze and note. With a mouse: buttons that show on hover or
 * focus, each opening a popover. On touch: a 40px "⋯" that opens the same
 * in a bottom sheet (no hover, no long-press).
 * Each posts its op and puts the server's row in the cache.
 */
export function RowActions(props: {
	row: HomeRow;
	viewer: string;
	/** The answer hid the row: it moved behind its section's footer. */
	onHidden?: () => void;
}) {
	const { row } = props;
	const hover = useMedia("(hover: hover)");
	const client = useQueryClient();
	const [panel, setPanel] = useState<Panel | null>(null);
	const [sheet, setSheet] = useState(false);
	const wrapper = useRef<HTMLSpanElement>(null);
	const buttons = useRef(new Map<Panel, HTMLButtonElement>());
	const save = useMutation({
		mutationFn: (op: AnnotationOp) => postAnnotation(row, op),
		// A read of its repo already under way would land after the answer
		// and put the old row back: it's dropped, and the repo read again.
		onMutate: () => client.cancelQueries({ queryKey: repoKey(repoOf(row)) }),
		onSuccess: (answer) => {
			setRow(client, answer);
			void client.invalidateQueries({ queryKey: repoKey(repoOf(row)) });
			setPanel(null);
			setSheet(false);
			if (answer.hidden !== null && row.hidden === null) props.onHidden?.();
		},
	});
	const pick = (op: AnnotationOp) => save.mutate(op);
	// Pass to… (CAR-47): open PRs only; its answer moves the row at once.
	const panels = PANELS.filter((p) => p.id !== "pass" || row.state === "OPEN");
	const passed = (attention: PrAttention) => {
		void client.cancelQueries({ queryKey: repoKey(repoOf(row)) });
		setRow(client, passedRow(row, attention, props.viewer));
		void client.invalidateQueries({ queryKey: repoKey(repoOf(row)) });
	};
	// A hidden row's Wake up: ends the snooze at once.
	const hidden = row.hidden !== null;
	const wake = () => save.mutate({ op: "wake" });
	usePopoverClose(wrapper, panel !== null && hover, (byKey) => {
		if (byKey && panel) buttons.current.get(panel)?.focus();
		setPanel(null);
	});

	const body = (p: Panel) =>
		p === "snooze" ? (
			<SnoozePanel onPick={pick} />
		) : p === "pass" ? (
			<PassTo
				owner={row.owner}
				repo={row.repo}
				number={row.number}
				attention={row.attention}
				people={row.people}
				viewer={props.viewer}
				onAnswer={passed}
				onDone={() => {
					setPanel(null);
					setSheet(false);
				}}
			/>
		) : (
			<NotePanel note={row.annotations.note ?? ""} onPick={pick} />
		);

	if (!hover) {
		return (
			<>
				<button
					type="button"
					aria-label={`Actions for #${row.number}`}
					aria-haspopup="dialog"
					onClick={() => {
						setPanel(null);
						setSheet(true);
					}}
					// Floats at the row's top right, over the title line's end.
					className="absolute top-0.5 right-0.5 z-10 flex h-10 w-10 items-center justify-center rounded-md text-ink-soft hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					<KebabHorizontalIcon aria-hidden />
				</button>
				<Sheet
					open={sheet}
					// The people picker needs the room (Waiting on's sheet did).
					full={panel === "pass"}
					title={`#${row.number}`}
					onClose={() => setSheet(false)}
				>
					{panel ? (
						body(panel)
					) : (
						<div className="space-y-0.5">
							{hidden && (
								<button
									type="button"
									className={itemClass}
									onClick={wake}
									disabled={save.isPending}
								>
									<BellIcon aria-hidden className="text-muted" />
									Wake up
								</button>
							)}
							{panels.map((p) => (
								<button
									key={p.id}
									type="button"
									className={itemClass}
									onClick={() => setPanel(p.id)}
								>
									<span className="text-muted">{p.icon}</span>
									{p.label}
								</button>
							))}
						</div>
					)}
					{save.isError && <ErrorMessage error={save.error} />}
				</Sheet>
			</>
		);
	}

	return (
		<span
			ref={wrapper}
			data-row-actions
			// A small bar floating over the row's right end, inside the row
			// (never up under the sticky column header) and clear of its age:
			// in columns (lg) just left of Updated (w-28, the triage slot after
			// it, their gap and the row's padding), stacked at the title line's end (the age is on the
			// line below). Shown on hover and keyboard focus, taking no room
			// in the row. Open, above the later rows' z-10 icons (one stacking
			// context).
			className={`absolute top-1.5 right-2 flex lg:top-1/2 lg:right-[11.5rem] lg:-translate-y-1/2 items-center gap-0.5 rounded-lg border border-edge bg-overlay p-0.5 shadow-float ${
				panel
					? "z-30"
					: "pointer-events-none z-20 opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
			}`}
		>
			{hidden && (
				<BarButton label="Wake up" onClick={wake} disabled={save.isPending}>
					<BellIcon aria-hidden />
				</BarButton>
			)}
			{panels.map((p) => (
				<BarButton
					key={p.id}
					label={p.label}
					popup
					expanded={panel === p.id}
					buttonRef={(el) => {
						if (el) buttons.current.set(p.id, el);
						else buttons.current.delete(p.id);
					}}
					onClick={() => setPanel((o) => (o === p.id ? null : p.id))}
				>
					{p.icon}
				</BarButton>
			))}
			{panel && (
				<Popover label={PANELS.find((p) => p.id === panel)?.label ?? ""}>
					{body(panel)}
					{save.isError && <ErrorMessage error={save.error} />}
				</Popover>
			)}
			{!panel && save.isError && (
				<span className="absolute top-full right-0 z-40 mt-1 w-72">
					<ErrorMessage error={save.error} />
				</span>
			)}
		</span>
	);
}

/**
 * One of the floating bar's icon buttons, with its tooltip: compact for a
 * mouse, 40px wherever a finger may press it (a touch-screen laptop
 * reports hover too).
 */
function BarButton(props: {
	label: string;
	onClick: () => void;
	children: ReactNode;
	disabled?: boolean;
	/** Opens a popover: aria-haspopup and aria-expanded. */
	popup?: boolean;
	expanded?: boolean;
	buttonRef?: (el: HTMLButtonElement | null) => void;
}) {
	return (
		<Tooltip content={props.label} describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					ref={(el) => {
						trigger.ref(el);
						props.buttonRef?.(el);
					}}
					aria-label={props.label}
					aria-haspopup={props.popup ? "dialog" : undefined}
					aria-expanded={props.popup ? !!props.expanded : undefined}
					onClick={props.onClick}
					disabled={props.disabled}
					className="flex h-7 w-7 items-center justify-center rounded-md text-muted any-pointer-coarse:h-10 any-pointer-coarse:w-10 hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60 aria-expanded:bg-pressed aria-expanded:text-ink"
				>
					{props.children}
				</button>
			)}
		</Tooltip>
	);
}

/** While `open`, a popover in `wrapper` closes on Escape (`byKey`) and on a press or focus elsewhere. */
export function usePopoverClose(
	wrapper: RefObject<HTMLElement | null>,
	open: boolean,
	close: (byKey: boolean) => void,
): void {
	const latest = useRef(close);
	latest.current = close;
	useEffect(() => {
		if (!open) return;
		const outside = (e: Event) => {
			if (!wrapper.current?.contains(e.target as Node)) latest.current(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				latest.current(true);
			}
		};
		document.addEventListener("pointerdown", outside);
		document.addEventListener("focusin", outside);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("pointerdown", outside);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("keydown", onKey);
		};
	}, [open, wrapper]);
}

export function Popover(props: {
	label: string;
	/** Over its button, for one at the end of its page. */
	above?: boolean;
	children: ReactNode;
}) {
	const id = useId();
	return (
		<div
			role="dialog"
			aria-labelledby={id}
			className={`absolute right-0 z-40 w-72 ${props.above ? "bottom-full mb-2" : "top-full mt-1"} rounded-lg border border-edge bg-overlay p-1.5 text-ink shadow-float`}
		>
			<h3
				id={id}
				className="px-2.5 pt-1 pb-1.5 text-xs font-bold tracking-[0.12em] text-faint uppercase"
			>
				{props.label}
			</h3>
			{props.children}
		</div>
	);
}

/**
 * A bottom sheet (modal dialog): Close, Escape or the backdrop close it.
 * As tall as what it holds, or `full`: 85% of the window whatever it holds.
 */
export function Sheet(props: {
	open: boolean;
	full?: boolean;
	title: string;
	onClose: () => void;
	children: ReactNode;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		if (!props.open) {
			if (d.hasAttribute("open")) {
				if (typeof d.close === "function") d.close();
				else d.removeAttribute("open");
			}
			return;
		}
		if (d.hasAttribute("open")) return;
		if (typeof d.showModal === "function") d.showModal();
		else d.setAttribute("open", "");
	}, [props.open]);
	return (
		<dialog
			ref={dialog}
			aria-labelledby={titleId}
			onClose={props.onClose}
			onCancel={(e) => {
				e.preventDefault();
				props.onClose();
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.preventDefault();
					props.onClose();
				}
			}}
			onClick={(e) => {
				// A click on the backdrop lands on the dialog itself.
				if (e.target === dialog.current) props.onClose();
			}}
			className={`m-0 mt-auto max-h-[85dvh] w-full max-w-none rounded-t-2xl ${props.full ? "h-[85dvh]" : ""} border-t border-edge bg-surface p-0 text-ink shadow-sheet backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px]`}
		>
			<div className="flex items-center justify-between border-b border-line py-1 pr-1 pl-4">
				<h2
					id={titleId}
					className="min-w-0 flex-1 text-xs font-semibold tracking-[0.18em] text-label uppercase"
				>
					{/* A title may hold a name of the reader's (a glossary book's). */}
					<FiligreeLabel label={props.title} truncate />
				</h2>
				<button
					type="button"
					onClick={props.onClose}
					className="h-10 rounded-md px-3 text-sm font-medium hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					Close
				</button>
			</div>
			{props.open && <div className="px-2 pt-2 pb-6">{props.children}</div>}
		</dialog>
	);
}
