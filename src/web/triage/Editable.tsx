import { PencilIcon, PersonIcon } from "@primer/octicons-react";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import type { Shown, Target, TargetField } from "../../shared/triage";
import {
	CommentPreview,
	PreviewToggle,
	useWritePreview,
} from "../CommentPreview";
import { LabeledIcon } from "../overview/parts";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { afterPress } from "./afterPress";
import { fieldName } from "./focusField";
import { ICON_BUTTON } from "./parts";
import { useFieldEdit, useLeave } from "./useFieldEdit";
import type { EditTriage } from "./useTriage";

const TEXT_BUTTON =
	"flex h-10 items-center rounded-md px-3 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";

/**
 * A text of the triage, drawn by `children`, with the pencil that opens it
 * in a box in its place (CAR-604), Write and Preview on it unless it is of
 * one line. It is saved when the box loses the focus, on Ctrl/Cmd+Enter
 * (Enter too, for one line) and on Save; an unchanged text sends nothing.
 * The box closes at once and the new text shows with the person icon, the
 * pencil a spinner until the answer is in: the answer moves nothing.
 * Refused, the box opens again with the text as typed and why. What is
 * typed while a save is out stays, whatever its answer, and all of it
 * outlives this box (useFieldEdit).
 */
export function Editable(props: {
	shown: Shown<string>;
	target: Target;
	field: TargetField;
	/** What it is, in its controls' names and Undo's: "the summary". */
	name: string;
	/** Absent: it can't be edited here. */
	edit?: EditTriage | undefined;
	/** One line of plain text. */
	line?: boolean;
	/**
	 * In a bubble of its own (an ask): a press on the text opens the box, in
	 * the text's very place with no buttons of its own (it saves on Enter
	 * and on leaving, Escape gives up), so opening it moves nothing. `after`:
	 * the bubble's last control, given whether a save is out: on a phone the
	 * spinner then takes its place, as the pencil has none there.
	 */
	bubble?: { after: (saving: boolean) => ReactNode; own: boolean };
	children: (text: string) => ReactNode;
}): ReactNode {
	const { shown, target, field, name, edit, line = false, bubble } = props;
	const text = useFieldEdit({ shown, target, field, what: name, edit });
	const { open, out, error, refusal } = text.state;
	/** The box is about to close: a refusal, or the focus back in it, keeps it open. */
	const closing = useRef(false);
	const asking = useRef(false);
	const focusNext = useRef<"box" | "pencil" | null>(null);
	const onPencil = useRef(false);
	const refused = useRef(refusal);
	const box = useRef<HTMLTextAreaElement>(null);
	const pencil = useRef<HTMLButtonElement | null>(null);
	const typed = text.value;
	const view = useWritePreview({
		initial: "write",
		text: typed,
		box,
		off: line,
	});
	const previewing = view.mode === "preview";

	useLayoutEffect(() => {
		// Refused with the keyboard on the pencil the box takes the place of.
		if (refusal > refused.current && onPencil.current) {
			focusNext.current = "box";
		}
		refused.current = refusal;
		const to = focusNext.current;
		focusNext.current = null;
		if (to === "pencil") pencil.current?.focus({ preventScroll: true });
		const el = box.current;
		if (to !== "box" || !el) return;
		onPencil.current = false;
		el.focus({ preventScroll: true });
		el.setSelectionRange(el.value.length, el.value.length);
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured as the text changes.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el || previewing) return;
		el.style.height = "auto";
		// Its borders, which the content's height leaves out.
		el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
	}, [typed, previewing, open]);
	// Gone from the page, a box with nothing typed in it isn't kept open.
	const latest = useRef(text);
	latest.current = text;
	useEffect(
		() => () => {
			const { read, setOpen } = latest.current;
			if (read().open && read().draft === null) setOpen(false);
		},
		[],
	);

	const close = (focus?: "pencil") => {
		closing.current = false;
		focusNext.current = focus ?? null;
		text.setOpen(false);
		view.choose("write");
	};
	const save = () => {
		if (text.save()) close("pencil");
	};
	const cancel = () => {
		// The question takes the focus: that is no blur of the reviewer's.
		asking.current = true;
		const drop = !text.changed() || window.confirm("Discard your edit?");
		asking.current = false;
		if (!drop) return;
		text.drop();
		close("pencil");
	};
	const leave = useLeave(() => {
		if (asking.current || !text.save()) return;
		closing.current = true;
		afterPress(() => {
			if (closing.current && text.read().error === null) close();
		});
	});
	const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
		view.onKeyDown(e);
		if (e.nativeEvent.isComposing) return;
		if (e.key === "Enter" && (line || e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			save();
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			cancel();
		}
	};

	if (!edit) return props.children(shown.value);
	const show = () => {
		focusNext.current = "box";
		text.setOpen(true);
	};
	const alert = error && (
		<p role="alert" className="text-sm break-words text-bad">
			{error}
		</p>
	);
	const pencilButton = (
		<Tooltip content={`Edit ${name}`} describe={false} lazy>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					ref={(el) => {
						trigger.ref(el);
						pencil.current = el;
					}}
					onFocus={(e) => {
						trigger.onFocus(e);
						onPencil.current = true;
					}}
					onBlur={() => {
						trigger.onBlur();
						onPencil.current = false;
					}}
					data-field-edit=""
					aria-label={`Edit ${name}`}
					aria-busy={out || undefined}
					onClick={show}
					className={`${ICON_BUTTON} ${bubble && !out ? "max-sm:not-focus-visible:sr-only" : ""}`}
				>
					{out ? (
						<Spinner label={`Saving ${name}`} size={16} />
					) : (
						<PencilIcon size={16} aria-hidden />
					)}
				</button>
			)}
		</Tooltip>
	);
	const person = text.byHand && !bubble?.own && (
		<LabeledIcon
			icon={PersonIcon}
			label="Edited by you"
			className="text-accent"
		/>
	);
	if (bubble) {
		return (
			<>
				{/* biome-ignore lint/a11y/noStaticElementInteractions: the box's own focus and keys, bubbled. */}
				<div
					{...(open ? leave : {})}
					data-testid={open ? "triage-edit" : undefined}
					data-triage-field={fieldName(target, field)}
					className="flex min-w-0 items-start outline-none"
					onFocus={() => {
						closing.current = false;
					}}
				>
					{open ? (
						<textarea
							ref={box}
							aria-label={`Edit ${name}`}
							aria-invalid={error ? true : undefined}
							rows={1}
							value={typed}
							onChange={(e) => text.change(e.target.value)}
							onKeyDown={onKeyDown}
							// The bubble shows the focus.
							className="block max-h-96 min-w-0 flex-1 resize-none bg-transparent py-2.5 text-sm leading-5 text-ink outline-none"
						/>
					) : (
						// biome-ignore lint/a11y/noStaticElementInteractions: the pencil is the keyboard's way.
						// biome-ignore lint/a11y/useKeyWithClickEvents: as above.
						<div
							className="min-w-0 flex-1 cursor-text"
							onClick={() => {
								// Text picked to be copied isn't a press on it.
								if (!window.getSelection()?.toString()) show();
							}}
						>
							{props.children(text.clean(typed))}
						</div>
					)}
					<span className="flex shrink-0 items-center">
						{person}
						{open ? (
							// The pencil's slot, kept: the text wraps as it did.
							<span
								className={`flex size-10 items-center justify-center ${out ? "" : "max-sm:hidden"}`}
							>
								{out && <Spinner label={`Saving ${name}`} size={16} />}
							</span>
						) : (
							pencilButton
						)}
						{bubble.after(out)}
					</span>
				</div>
				{open && alert}
			</>
		);
	}
	if (open) {
		return (
			// biome-ignore lint/a11y/noStaticElementInteractions: the box's own focus and keys, bubbled.
			<div
				{...leave}
				data-testid="triage-edit"
				data-triage-field={fieldName(target, field)}
				className="min-w-0 space-y-1.5 outline-none"
				onFocus={() => {
					closing.current = false;
				}}
			>
				<textarea
					ref={box}
					hidden={previewing}
					aria-label={`Edit ${name}`}
					aria-invalid={error ? true : undefined}
					rows={line ? 1 : 3}
					value={typed}
					onChange={(e) => text.change(e.target.value)}
					onKeyDown={onKeyDown}
					className="block max-h-96 min-h-10 w-full min-w-0 resize-none rounded-md border border-line-strong bg-canvas px-3 py-2 text-sm leading-normal text-ink focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent"
				/>
				{previewing && (
					<CommentPreview
						text={typed}
						{...view.previewProps}
						onKeyDown={onKeyDown}
						className="max-h-96 min-h-10"
					>
						{props.children(typed)}
					</CommentPreview>
				)}
				{alert}
				<div className="flex flex-wrap items-center justify-end gap-2">
					{line ? (
						<span className="mr-auto" />
					) : (
						<PreviewToggle
							{...view.toggleProps}
							unseen={!view.toggle}
							className="mr-auto"
						/>
					)}
					{/* A kept slot: the spinner moves nothing. */}
					<span className="flex w-4 shrink-0">
						{out && <Spinner label={`Saving ${name}`} size={16} />}
					</span>
					<button type="button" onClick={cancel} className={TEXT_BUTTON}>
						Cancel
					</button>
					<button
						type="button"
						onClick={save}
						className="flex h-10 items-center rounded-md border border-accent/60 bg-accent/15 px-4 text-sm font-semibold text-link hover:bg-accent/25 focus-visible:outline-2 focus-visible:outline-accent"
					>
						Save
					</button>
				</div>
			</div>
		);
	}
	return (
		<div
			data-triage-field={fieldName(target, field)}
			className="flex min-w-0 items-start gap-1"
		>
			<div className="min-w-0 flex-1">{props.children(text.clean(typed))}</div>
			<div className="-my-2 -mr-2 flex shrink-0 items-center">
				{person}
				{pencilButton}
			</div>
		</div>
	);
}
