import { PencilIcon, PersonIcon } from "@primer/octicons-react";
import {
	type FocusEvent,
	type KeyboardEvent,
	type ReactNode,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { Shown, Target, TargetField } from "../../shared/triage";
import { cleanValue, editProblem } from "../../shared/triageLimits";
import {
	CommentPreview,
	PreviewToggle,
	useWritePreview,
} from "../CommentPreview";
import { LabeledIcon } from "../overview/parts";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { afterPress } from "./afterPress";
import { backTo, changeTo, type EditTriage } from "./useTriage";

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
 * typed while a save is out stays, whatever its answer.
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
	/** A save was refused, and its box is open again: what holds it should show. */
	onFailed?: () => void;
	children: (text: string) => ReactNode;
}): ReactNode {
	const { shown, target, field, name, edit, line = false } = props;
	const [open, setOpen] = useState(false);
	/** The text typed, until it is what the server has. */
	const [draft, setDraft] = useState<string | null>(null);
	/** The save out, the latest: its text as typed. */
	const [out, setOut] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const latest = useRef<{ typed: string; text: string } | null>(null);
	/** The box is about to close: a refusal, or the focus back in it, keeps it open. */
	const closing = useRef(false);
	const asking = useRef(false);
	const focusNext = useRef<"box" | "pencil" | null>(null);
	const box = useRef<HTMLTextAreaElement>(null);
	const pencil = useRef<HTMLButtonElement | null>(null);
	const typed = draft ?? shown.value;
	const view = useWritePreview({
		initial: "write",
		text: typed,
		box,
		off: line,
	});
	const previewing = view.mode === "preview";
	const clean = (text: string) => cleanValue(target, field, text);

	useLayoutEffect(() => {
		const to = focusNext.current;
		focusNext.current = null;
		if (to === "pencil") pencil.current?.focus({ preventScroll: true });
		const el = box.current;
		if (to !== "box" || !el) return;
		el.focus({ preventScroll: true });
		el.setSelectionRange(el.value.length, el.value.length);
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured as the text changes.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el || previewing) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + 2}px`;
	}, [typed, previewing, open]);

	if (!edit) return props.children(shown.value);

	const close = (focus?: "pencil") => {
		closing.current = false;
		focusNext.current = focus ?? null;
		setOpen(false);
		view.choose("write");
	};
	const send = (text: string) => {
		const before = latest.current;
		const mine = { typed, text };
		latest.current = mine;
		setOut(typed);
		setError(null);
		edit(changeTo(target, field, shown, text), {
			what: name,
			change: before
				? { target, field, value: before.text }
				: backTo(target, field, shown),
		})
			.then(() => setDraft((d) => (d === mine.typed ? null : d)))
			.catch((e: Error) => {
				// A later text took its place, and has its own answer coming.
				if (latest.current !== mine) return;
				closing.current = false;
				if (document.activeElement === pencil.current) {
					focusNext.current = "box";
				}
				setError(e.message);
				setOpen(true);
				props.onFailed?.();
			})
			.finally(() => {
				if (latest.current !== mine) return;
				latest.current = null;
				setOut(null);
			});
	};
	/** Saves what is typed, if it changes anything. False: refused here, the box stays. */
	const commit = (): boolean => {
		const text = clean(typed);
		if (text === (latest.current?.text ?? shown.value)) {
			if (!latest.current) setDraft(null);
			setError(null);
			return true;
		}
		const problem = editProblem(target, field, text);
		if (problem) {
			setError(`Not saved: ${problem}`);
			return false;
		}
		send(text);
		return true;
	};
	const save = () => {
		if (commit()) close("pencil");
	};
	const cancel = () => {
		const changed = clean(typed) !== (latest.current?.text ?? shown.value);
		// The question takes the focus: that is no blur of the reviewer's.
		asking.current = true;
		const drop = !changed || window.confirm("Discard your edit?");
		asking.current = false;
		if (!drop) return;
		setDraft(latest.current?.typed ?? null);
		setError(null);
		close("pencil");
	};
	const onBlur = (e: FocusEvent<HTMLElement>) => {
		if (e.currentTarget.contains(e.relatedTarget)) return;
		// The window lost the focus, not the box.
		if (asking.current || document.activeElement === e.target) return;
		if (!commit()) return;
		closing.current = true;
		afterPress(() => {
			if (closing.current) close();
		});
	};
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

	if (open) {
		return (
			// biome-ignore lint/a11y/noStaticElementInteractions: the box's own focus and keys, bubbled.
			<div
				data-testid="triage-edit"
				className="min-w-0 space-y-1.5"
				onBlur={onBlur}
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
					onChange={(e) => {
						setDraft(e.target.value);
						if (!latest.current) setError(null);
					}}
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
				{error && (
					<p role="alert" className="text-sm break-words text-bad">
						{error}
					</p>
				)}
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
						{out !== null && <Spinner label={`Saving ${name}`} size={16} />}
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
	const text = draft === null ? shown.value : clean(draft);
	const byHand =
		draft === null
			? shown.by === "human"
			: "value" in changeTo(target, field, shown, text);
	return (
		<div className="flex min-w-0 items-start gap-1">
			<div className="min-w-0 flex-1">{props.children(text)}</div>
			<div className="-my-2 -mr-2 flex shrink-0 items-center">
				{byHand && (
					<LabeledIcon
						icon={PersonIcon}
						label="Edited by you"
						className="text-accent"
					/>
				)}
				<Tooltip content={`Edit ${name}`} describe={false} lazy>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							ref={(el) => {
								trigger.ref(el);
								pencil.current = el;
							}}
							aria-label={`Edit ${name}`}
							aria-busy={out !== null || undefined}
							onClick={() => {
								focusNext.current = "box";
								setOpen(true);
							}}
							className="flex size-10 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
						>
							{out === null ? (
								<PencilIcon size={16} aria-hidden />
							) : (
								<Spinner label={`Saving ${name}`} size={16} />
							)}
						</button>
					)}
				</Tooltip>
			</div>
		</div>
	);
}
