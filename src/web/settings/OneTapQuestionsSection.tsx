import {
	AlertIcon,
	ArrowDownIcon,
	ArrowUpIcon,
	PlusIcon,
	XIcon,
} from "@primer/octicons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	DEFAULT_QUESTIONS,
	QUESTION_LIMITS,
	QUESTION_LIST_NAMES,
	QUESTION_LISTS,
	type QuestionList,
	type QuestionsAnswer,
	questionListAnchor,
	questionProblem,
} from "../../shared/quickQuestions";
import { QuestionText } from "../agent/QuickQuestionChips";
import {
	deleteQuestions,
	putQuestions,
	QUESTIONS_KEY,
	questionsQuery,
} from "../agent/questionsApi";
import { SkillHint, useSkillPicker } from "../agent/SkillPicker";
import { SkeletonBar, Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";

/**
 * Global settings' "One-tap questions" (CAR-204): the reviewer's lists of
 * the questions above every Ask agent box, one block per list. Every
 * change saves at once (no Save button); Remove and Reset ask first in
 * place ("Remove?", "Reset?"), then offer Undo for a few seconds. A
 * failed save keeps the reviewer's version on screen with Retry.
 */

/** How long "Remove?"/"Reset?" waits for the second press. */
export const CONFIRM_MS = 4000;
/** How long Undo shows after a remove or a reset. */
export const UNDO_MS = 6000;

/** The section's own anchor (the pen links it while no list is known). */
const SECTION_ANCHOR = "one-tap";

const ICON_BUTTON =
	"flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:text-faint disabled:opacity-50 disabled:hover:bg-transparent";
const TEXT_BUTTON =
	"inline-flex h-10 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent";

export function OneTapQuestionsSection() {
	const read = useQuery(questionsQuery);
	const data = read.data;
	// `#one-tap-<list>` (the pen by the chips): that list in sight, its
	// name focused, once the lists are on screen.
	const landed = useRef(false);
	useEffect(() => {
		if (!data || landed.current) return;
		landed.current = true;
		const hash = decodeURIComponent(window.location.hash.slice(1));
		if (!hash.startsWith(SECTION_ANCHOR)) return;
		const el = document.getElementById(hash);
		if (!el) return;
		el.scrollIntoView?.({ block: "start" });
		const name = el.querySelector<HTMLElement>("[data-list-name]") ?? el;
		name.focus({ preventScroll: true });
		// Again after the router's own scroll on arriving, which may follow.
		requestAnimationFrame(() => el.scrollIntoView?.({ block: "start" }));
	}, [data]);
	return (
		<section
			id={SECTION_ANCHOR}
			aria-labelledby="settings-one-tap"
			aria-busy={read.isPending || undefined}
			data-testid="settings-one-tap"
			className="scroll-mt-4 rounded-lg border border-line bg-surface px-4 py-3"
		>
			<h2
				id="settings-one-tap"
				className="mb-1 text-xs font-semibold tracking-[0.18em] text-label uppercase"
			>
				One-tap questions
			</h2>
			{data ? (
				<div className="space-y-4 text-sm">
					{QUESTION_LISTS.map((list) => (
						<ListBlock key={list} list={list} answer={data} />
					))}
				</div>
			) : read.isError ? (
				<p
					role="alert"
					data-testid="one-tap-read-error"
					className="flex min-h-10 flex-wrap items-center gap-2 text-sm text-bad"
				>
					<AlertIcon size={14} aria-hidden className="shrink-0" />
					<span className="min-w-0">{read.error.message}</span>
					<button
						type="button"
						onClick={() => void read.refetch()}
						className={`${TEXT_BUTTON} border border-line-strong text-ink hover:bg-overlay`}
					>
						Retry
					</button>
				</p>
			) : (
				<div data-testid="one-tap-loading" className="space-y-2 py-1">
					<Spinner label="Loading the one-tap questions" className="min-h-10" />
					<SkeletonBar className="w-48 max-w-full" />
					<SkeletonBar className="w-72 max-w-full" />
					<SkeletonBar className="w-60 max-w-full" />
				</div>
			)}
		</section>
	);
}

/** An entry being edited: its place, or "new" for Add's field at the end. */
type Editing = { at: number | "new" } | null;
/** What waits for its second press. */
type Confirming = { kind: "remove"; question: string } | { kind: "reset" };
/** What Undo puts back, while it shows. */
type Undo =
	| { kind: "remove"; question: string; at: number }
	| { kind: "reset"; before: string[] };

/** The reviewer's version while it saves or after a save failed. */
interface Local {
	questions: string[];
	edited: boolean;
}

function ListBlock(props: { list: QuestionList; answer: QuestionsAnswer }) {
	const { list } = props;
	const client = useQueryClient();
	const [local, setLocal] = useState<Local | null>(null);
	const [saving, setSaving] = useState(0);
	const [failed, setFailed] = useState<{
		message: string;
		retry: () => void;
	} | null>(null);
	const [editing, setEditing] = useState<Editing>(null);
	const [confirming, setConfirming] = useState<Confirming | null>(null);
	const [undo, setUndo] = useState<Undo | null>(null);
	const chain = useRef<Promise<unknown>>(Promise.resolve());
	const seq = useRef(0);
	const questions = local?.questions ?? props.answer.lists[list];
	const edited = local?.edited ?? props.answer.edited[list];
	const name = QUESTION_LIST_NAMES[list];

	/**
	 * One write after the last (each its own snapshot: the last one wins).
	 * The reviewer's version stays on screen until the last write answers.
	 */
	const write = (next: Local, send: () => Promise<QuestionsAnswer>) => {
		setLocal(next);
		setFailed(null);
		const mine = ++seq.current;
		setSaving((n) => n + 1);
		const run = chain.current.then(async () => {
			try {
				const answer = await send();
				if (mine === seq.current) {
					client.setQueryData(QUESTIONS_KEY, answer);
					setLocal(null);
				}
			} catch (error) {
				if (mine === seq.current) {
					setFailed({
						message: (error as Error).message,
						retry: () => write(next, send),
					});
				}
			} finally {
				setSaving((n) => n - 1);
			}
		});
		chain.current = run;
	};
	const save = (next: string[]) =>
		write({ questions: next, edited: true }, () => putQuestions(list, next));
	const reset = () =>
		write({ questions: [...DEFAULT_QUESTIONS[list]], edited: false }, () =>
			deleteQuestions(list),
		);

	// Undo shows for a few seconds; a confirmation waits a few too.
	useEffect(() => {
		if (!undo) return;
		const t = setTimeout(() => setUndo(null), UNDO_MS);
		return () => clearTimeout(t);
	}, [undo]);
	useEffect(() => {
		if (!confirming) return;
		const t = setTimeout(() => setConfirming(null), CONFIRM_MS);
		// Escape or a press anywhere else cancels it.
		const key = (e: globalThis.KeyboardEvent) => {
			if (e.key === "Escape") setConfirming(null);
		};
		const press = (e: PointerEvent) => {
			const target = e.target as Element | null;
			if (!target?.closest?.("[data-confirm]")) setConfirming(null);
		};
		document.addEventListener("keydown", key);
		document.addEventListener("pointerdown", press, true);
		return () => {
			clearTimeout(t);
			document.removeEventListener("keydown", key);
			document.removeEventListener("pointerdown", press, true);
		};
	}, [confirming]);

	const remove = (question: string) => {
		const at = questions.indexOf(question);
		if (at < 0) return;
		setConfirming(null);
		setUndo({ kind: "remove", question, at });
		save(questions.filter((q) => q !== question));
	};
	const doReset = () => {
		setConfirming(null);
		setUndo({ kind: "reset", before: [...questions] });
		reset();
	};
	const doUndo = () => {
		if (!undo) return;
		setUndo(null);
		if (undo.kind === "reset") save(undo.before);
		else if (!questions.includes(undo.question)) {
			const next = [...questions];
			next.splice(Math.min(undo.at, next.length), 0, undo.question);
			save(next);
		}
	};
	// A moved entry's arrow keeps focus (the other arrow at an end).
	const list_ = useRef<HTMLUListElement>(null);
	const moved = useRef<{ at: number; up: boolean } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs once the moved list is on screen.
	useLayoutEffect(() => {
		const m = moved.current;
		const ul = list_.current;
		if (!m || !ul) return;
		moved.current = null;
		const row = ul.children[m.at];
		const want = row?.querySelector<HTMLButtonElement>(
			`button[aria-label="${m.up ? "Move up" : "Move down"}"]`,
		);
		const other = row?.querySelector<HTMLButtonElement>(
			`button[aria-label="${m.up ? "Move down" : "Move up"}"]`,
		);
		(want && !want.disabled ? want : other)?.focus();
	}, [questions]);
	const move = (i: number, by: -1 | 1) => {
		moved.current = { at: i + by, up: by < 0 };
		const next = [...questions];
		const [q] = next.splice(i, 1);
		next.splice(i + by, 0, q as string);
		save(next);
	};
	/** An edit's end: saved, refused (why), or an emptied entry dropped. */
	const commit = (at: number | "new", text: string): string | null => {
		const t = text.trim();
		const others =
			at === "new" ? questions : questions.filter((_, i) => i !== at);
		if (!t) {
			setEditing(null);
			if (at !== "new") remove(questions[at] as string);
			return null;
		}
		const problem = questionProblem(t, others);
		if (problem === "duplicate") return "Already in the list";
		if (problem === "long") {
			return `Too long: ${QUESTION_LIMITS.chars} characters at most`;
		}
		setEditing(null);
		if (at === "new") save([...questions, t]);
		else if (t !== questions[at]) {
			save(questions.map((q, i) => (i === at ? t : q)));
		}
		return null;
	};

	const full = questions.length >= QUESTION_LIMITS.entries;
	const anchor = questionListAnchor(list);
	const resetConfirming = confirming?.kind === "reset";
	return (
		<section
			id={anchor}
			data-testid={anchor}
			aria-labelledby={`${anchor}-name`}
			aria-busy={saving > 0 || undefined}
			className="scroll-mt-4"
		>
			<div className="flex min-h-10 flex-wrap items-center gap-2">
				<h3
					id={`${anchor}-name`}
					data-list-name
					tabIndex={-1}
					className="font-semibold text-ink focus-visible:outline-2 focus-visible:outline-accent"
				>
					{name}
				</h3>
				{/* A kept slot: the spinner moves nothing. */}
				<span className="flex w-4 shrink-0 items-center">
					{saving > 0 && <Spinner label={`Saving ${name}`} size={14} />}
				</span>
				<span className="ml-auto flex items-center">
					{undo?.kind === "reset" ? (
						<UndoButton onUndo={doUndo} what={`Reset ${name}`} />
					) : (
						edited && (
							<button
								type="button"
								data-confirm={resetConfirming || undefined}
								aria-label={
									resetConfirming ? `Reset ${name}?` : `Reset ${name}`
								}
								onClick={() =>
									resetConfirming ? doReset() : setConfirming({ kind: "reset" })
								}
								className={`${TEXT_BUTTON} ${
									resetConfirming
										? "bg-bad/15 text-bad hover:bg-bad/25"
										: "text-link hover:bg-overlay"
								}`}
							>
								{resetConfirming ? "Reset?" : "Reset"}
							</button>
						)
					)}
				</span>
			</div>
			{failed && (
				<p
					role="alert"
					data-testid="one-tap-save-error"
					className="flex min-h-10 flex-wrap items-center gap-2 text-bad"
				>
					<AlertIcon size={14} aria-hidden className="shrink-0" />
					<span className="min-w-0">Not saved: {failed.message}</span>
					<button
						type="button"
						onClick={failed.retry}
						className={`${TEXT_BUTTON} border border-line-strong text-ink hover:bg-overlay`}
					>
						Retry
					</button>
				</p>
			)}
			<ul ref={list_} className="m-0 list-none space-y-1 p-0">
				{questions.map((q, i) => (
					<li
						key={q}
						data-testid="one-tap-entry"
						className="flex min-w-0 items-start gap-1 rounded-md border border-line bg-raised pl-1"
					>
						{editing?.at === i ? (
							<EntryEditor
								initial={q}
								onCommit={(t) => commit(i, t)}
								onCancel={() => setEditing(null)}
							/>
						) : (
							<button
								type="button"
								aria-label="Edit question"
								data-testid="one-tap-entry-text"
								onClick={() => {
									setConfirming(null);
									setEditing({ at: i });
								}}
								className="min-h-10 min-w-0 flex-1 rounded-md px-2 py-2 text-left break-words whitespace-pre-wrap text-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
							>
								<QuestionText text={q} />
							</button>
						)}
						<IconButton
							label="Move up"
							disabled={i === 0}
							onClick={() => move(i, -1)}
						>
							<ArrowUpIcon size={16} aria-hidden />
						</IconButton>
						<IconButton
							label="Move down"
							disabled={i === questions.length - 1}
							onClick={() => move(i, 1)}
						>
							<ArrowDownIcon size={16} aria-hidden />
						</IconButton>
						{confirming?.kind === "remove" && confirming.question === q ? (
							<button
								type="button"
								data-confirm
								aria-label="Remove?"
								onClick={() => remove(q)}
								className={`${TEXT_BUTTON} bg-bad/15 text-bad hover:bg-bad/25`}
							>
								Remove?
							</button>
						) : (
							<IconButton
								label="Remove"
								onClick={() => setConfirming({ kind: "remove", question: q })}
							>
								<XIcon size={16} aria-hidden />
							</IconButton>
						)}
					</li>
				))}
				{undo?.kind === "remove" && (
					<li className="flex min-h-10 items-center gap-2 px-2 text-muted">
						<span className="min-w-0 truncate line-through">
							<QuestionText text={undo.question} />
						</span>
						<UndoButton onUndo={doUndo} what={`Remove "${undo.question}"`} />
					</li>
				)}
				{editing?.at === "new" && (
					<li className="flex min-w-0 items-start gap-1 rounded-md border border-line bg-raised pl-1">
						<EntryEditor
							initial=""
							onCommit={(t) => commit("new", t)}
							onCancel={() => setEditing(null)}
						/>
					</li>
				)}
			</ul>
			{editing?.at !== "new" && (
				<Tooltip
					content={full ? `${QUESTION_LIMITS.entries} questions at most` : ""}
					describe={full}
					lazy={!full}
				>
					{(trigger) => (
						<button
							type="button"
							{...(full ? trigger : {})}
							aria-disabled={full || undefined}
							onClick={() => {
								if (full) return;
								setConfirming(null);
								setEditing({ at: "new" });
							}}
							className={`${TEXT_BUTTON} mt-1 ${
								full ? "text-faint" : "text-link hover:bg-overlay"
							}`}
						>
							<PlusIcon size={16} aria-hidden />
							Add question
						</button>
					)}
				</Tooltip>
			)}
		</section>
	);
}

function IconButton(props: {
	label: string;
	disabled?: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip content={props.label} describe={false} lazy>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={props.label}
					disabled={props.disabled}
					onClick={props.onClick}
					className={ICON_BUTTON}
				>
					{props.children}
				</button>
			)}
		</Tooltip>
	);
}

function UndoButton(props: { onUndo: () => void; what: string }) {
	return (
		<button
			type="button"
			data-testid="one-tap-undo"
			aria-label={`Undo: ${props.what}`}
			onClick={props.onUndo}
			className={`${TEXT_BUTTON} text-link hover:bg-overlay`}
		>
			Undo
		</button>
	);
}

/**
 * An entry's text field, growing to fit: Enter or leaving it saves,
 * Shift+Enter is a new line, Escape cancels. `/` at its start opens the
 * skill picker on the latest list crb has. A refused text shows why and
 * keeps the field open.
 */
function EntryEditor(props: {
	initial: string;
	onCommit: (text: string) => string | null;
	onCancel: () => void;
}) {
	const [text, setText] = useState(props.initial);
	const [note, setNote] = useState<string | null>(null);
	const box = useRef<HTMLTextAreaElement>(null);
	const done = useRef(false);
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.focus({ preventScroll: true });
		el.setSelectionRange(el.value.length, el.value.length);
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured as the text changes.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + 2}px`;
	}, [text]);
	const skills = useSkillPicker({
		text,
		setText: (t) => {
			setText(t);
			setNote(null);
		},
		box,
		source: "latest",
	});
	const commit = () => {
		if (done.current) return;
		const why = props.onCommit(text);
		if (why === null) done.current = true;
		setNote(why);
	};
	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (skills.onKeyDown(e)) return;
		if (e.nativeEvent.isComposing) return;
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			commit();
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			done.current = true;
			props.onCancel();
		}
	};
	return (
		<div className="min-w-0 flex-1 py-0.5">
			<div className="relative min-w-0">
				<textarea
					ref={box}
					aria-label="Question"
					data-testid="one-tap-editor"
					rows={1}
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						setNote(null);
					}}
					onKeyDown={onKeyDown}
					onBlur={commit}
					aria-invalid={note !== null || undefined}
					{...skills.boxProps}
					className="block max-h-96 min-h-10 w-full min-w-0 resize-none rounded-md border border-line-strong bg-surface px-2 py-2 text-sm leading-normal text-ink focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent"
				/>
				<SkillHint
					text={text}
					hint={skills.placeholder}
					className="rounded-md px-2 py-2 text-sm leading-normal"
				/>
				{skills.picker}
			</div>
			{note && (
				<p
					role="alert"
					data-testid="one-tap-note"
					className="px-1 pt-0.5 text-xs text-bad"
				>
					{note}
				</p>
			)}
		</div>
	);
}
