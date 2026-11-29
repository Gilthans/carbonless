import { useQuery } from "@tanstack/react-query";
import {
	type CSSProperties,
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { AgentSkill } from "../../shared/agent";
import { SkeletonBar, Spinner } from "../Spinner";
import { agentStatusQuery } from "./api";
import {
	insertSkill,
	matchSkills,
	type PickerState,
	pickerState,
	slashQuery,
	splitCall,
} from "./skills";

/**
 * The `/` picker on an agent box (CAR-251): typing `/` as a message's
 * first character lists the conversation's agent's own skills, filtered
 * by what follows. Arrows move, Enter or Tab inserts `/name `, Esc closes
 * and keeps the text; a tap inserts. The picker never sends, except that
 * Enter sends what's typed when there is nothing to insert (as its line
 * says). It floats above the box (a portal, fixed), so it moves nothing.
 */

/** Rows shown before the list scrolls. */
const MAX_ROWS = 8;
/** One row's height at most, for the list's height (a wrapped description is taller). */
const ROW_PX = 48;
const GAP = 4;
/** The list's widest, and the viewport's side gutter. */
const MAX_WIDTH = 384;
const GUTTER = 8;

interface Place {
	left: number;
	width: number;
	maxHeight: number;
	top?: number;
	bottom?: number;
}

/** Where the list goes: above the box, else below it when there is more room there. */
function placeOf(box: HTMLElement): Place {
	const r = box.getBoundingClientRect();
	const vw = window.innerWidth;
	const vh = window.innerHeight;
	const width = Math.min(Math.max(r.width, 256), MAX_WIDTH, vw - 2 * GUTTER);
	const left = Math.min(Math.max(r.left, GUTTER), vw - width - GUTTER);
	const above = r.top - GAP - GUTTER;
	const below = vh - r.bottom - GAP - GUTTER;
	const want = MAX_ROWS * ROW_PX + 40;
	if (above >= Math.min(want, 200) || above >= below) {
		return {
			left,
			width,
			bottom: vh - r.top + GAP,
			maxHeight: Math.max(Math.min(want, above), 96),
		};
	}
	return {
		left,
		width,
		top: r.bottom + GAP,
		maxHeight: Math.max(Math.min(want, below), 96),
	};
}

/** The caret in `box` (the text's end when unknown). */
const caretOf = (box: HTMLTextAreaElement | null, text: string) =>
	box && box.value === text ? (box.selectionStart ?? text.length) : text.length;

export function useSkillPicker(opts: {
	text: string;
	setText(t: string): void;
	box: RefObject<HTMLTextAreaElement | null>;
	/** The box's send (Ctrl/Cmd+Enter's), for Enter when there is nothing to insert. */
	send?: () => void;
}): {
	onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): boolean;
	picker: ReactNode;
	placeholder?: string;
	/** For the box: the listbox it controls and the highlighted option, while open. */
	boxProps: {
		"aria-controls"?: string;
		"aria-activedescendant"?: string;
	};
} {
	const { text, box } = opts;
	// Read only once a message starts with `/` (the page's chip reads it anyway).
	const status = useQuery({
		...agentStatusQuery,
		enabled: text.startsWith("/"),
	}).data;
	const state = pickerState(status);
	const [focused, setFocused] = useState(false);
	const [, setCaretTick] = useState(0);
	/** The text Esc closed the picker at: it opens again once the text changes. */
	const [dismissed, setDismissed] = useState<string | null>(null);
	const [active, setActive] = useState(0);
	// Focus and caret moves re-render: the query is the text up to the caret.
	useEffect(() => {
		const el = box.current;
		if (!el) return;
		const focus = () => setFocused(true);
		const blur = () => setFocused(false);
		const moved = () => setCaretTick((n) => n + 1);
		if (document.activeElement === el) setFocused(true);
		el.addEventListener("focus", focus);
		el.addEventListener("blur", blur);
		el.addEventListener("keyup", moved);
		el.addEventListener("click", moved);
		el.addEventListener("select", moved);
		return () => {
			el.removeEventListener("focus", focus);
			el.removeEventListener("blur", blur);
			el.removeEventListener("keyup", moved);
			el.removeEventListener("click", moved);
			el.removeEventListener("select", moved);
		};
	}, [box]);
	const query = slashQuery(text, caretOf(box.current, text));
	const open = query !== null && focused && dismissed !== text;
	const matches =
		state.kind === "list" && query !== null
			? matchSkills(state.skills, query)
			: [];
	const current = matches.length ? Math.min(active, matches.length - 1) : -1;
	// A new query starts at the first row.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset when the query changes.
	useEffect(() => setActive(0), [query]);
	const listId = useId();
	const optionId = useId();

	const choose = (skill: AgentSkill) => {
		const next = insertSkill(text, skill.name);
		opts.setText(next.text);
		requestAnimationFrame(() => {
			const el = box.current;
			if (!el) return;
			el.focus({ preventScroll: true });
			el.setSelectionRange(next.caret, next.caret);
			setCaretTick((n) => n + 1);
		});
	};

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
		if (!open || e.nativeEvent.isComposing) return false;
		// Ctrl/Cmd+Enter is the box's send, picker or not.
		if (e.ctrlKey || e.metaKey || e.altKey) return false;
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			setDismissed(text);
			return true;
		}
		if (current >= 0) {
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				const n = matches.length;
				setActive((current + (e.key === "ArrowDown" ? 1 : -1) + n) % n);
				return true;
			}
			if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
				e.preventDefault();
				choose(matches[current] as AgentSkill);
				return true;
			}
			return false;
		}
		// Nothing to insert: Enter sends what's typed, as the line says.
		if (e.key === "Enter" && !e.shiftKey && opts.send) {
			e.preventDefault();
			opts.send();
			return true;
		}
		return false;
	};

	// The hint shows while only `/name ` of a listed skill is in the box.
	const call = splitCall(text);
	const placeholder =
		call && call.rest === "" && text.endsWith(" ") && state.kind === "list"
			? state.skills.find((s) => s.name === call.command)?.hint
			: undefined;

	const picker = open ? (
		<PickerList
			box={box}
			state={state}
			query={query ?? ""}
			matches={matches}
			current={current}
			listId={listId}
			optionId={optionId}
			onChoose={choose}
			onHover={setActive}
		/>
	) : null;
	return {
		onKeyDown,
		picker,
		...(placeholder ? { placeholder } : {}),
		boxProps: open
			? {
					"aria-controls": listId,
					...(current >= 0
						? { "aria-activedescendant": `${optionId}-${current}` }
						: {}),
				}
			: {},
	};
}

/** The typed part of `name` in bold (the first match of `query`). */
function marked(name: string, query: string): ReactNode {
	if (!query) return name;
	const at = name.toLowerCase().indexOf(query.toLowerCase());
	if (at < 0) return name;
	return (
		<>
			{name.slice(0, at)}
			<b className="font-bold">{name.slice(at, at + query.length)}</b>
			{name.slice(at + query.length)}
		</>
	);
}

function PickerList(props: {
	box: RefObject<HTMLTextAreaElement | null>;
	state: PickerState;
	query: string;
	matches: AgentSkill[];
	current: number;
	listId: string;
	optionId: string;
	onChoose(skill: AgentSkill): void;
	onHover(i: number): void;
}) {
	const { box, state, query, matches } = props;
	const [place, setPlace] = useState<Place | null>(null);
	// Placed before paint, and again as the page scrolls or resizes.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		const update = () => setPlace(placeOf(el));
		update();
		window.addEventListener("scroll", update, true);
		window.addEventListener("resize", update);
		const ro =
			typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
		ro?.observe(el);
		return () => {
			window.removeEventListener("scroll", update, true);
			window.removeEventListener("resize", update);
			ro?.disconnect();
		};
	}, [box]);
	// The highlighted row stays in sight.
	useEffect(() => {
		if (props.current < 0) return;
		document
			.getElementById(`${props.optionId}-${props.current}`)
			?.scrollIntoView?.({ block: "nearest" });
	}, [props.current, props.optionId]);
	const style: CSSProperties = place
		? {
				left: place.left,
				width: place.width,
				maxHeight: place.maxHeight,
				...(place.top !== undefined ? { top: place.top } : {}),
				...(place.bottom !== undefined ? { bottom: place.bottom } : {}),
			}
		: { visibility: "hidden", left: 0, top: 0 };
	const typed = `/${query}`;
	const asTyped = (line: string) => (
		<p className="px-2.5 pb-1.5 text-xs text-faint">{line}</p>
	);
	let body: ReactNode;
	if (state.kind === "loading") {
		body = (
			<div aria-busy="true" data-testid="skill-picker-loading">
				<div className="flex min-h-10 items-center gap-2 px-2.5 text-sm text-muted">
					<Spinner label="Loading skills" size={14} />
					<span>Loading skills</span>
				</div>
				<div className="space-y-2 px-2.5 py-1.5">
					<SkeletonBar className="w-2/3" />
					<SkeletonBar className="w-1/2" />
				</div>
				{asTyped(`Enter sends ${typed} as typed`)}
			</div>
		);
	} else if (state.kind === "none") {
		body = (
			<div data-testid="skill-picker-none">
				<p className="flex min-h-10 items-center px-2.5 text-sm text-muted">
					{`${state.agent} reports no skills`}
				</p>
				{asTyped(`Enter sends ${typed} as typed`)}
			</div>
		);
	} else if (matches.length === 0) {
		body = (
			<div data-testid="skill-picker-nomatch">
				<p className="flex min-h-10 items-center px-2.5 text-sm text-muted">
					{`${typed} isn't in the list`}
				</p>
				{asTyped("Enter sends it as typed")}
			</div>
		);
	} else {
		body = (
			<div id={props.listId} role="listbox" aria-label="Skills">
				{matches.map((s, i) => {
					const selected = i === props.current;
					return (
						<div
							key={s.name}
							id={`${props.optionId}-${i}`}
							role="option"
							aria-selected={selected}
							tabIndex={-1}
							onClick={() => props.onChoose(s)}
							onKeyDown={() => {}}
							onMouseEnter={() => props.onHover(i)}
							className={`flex min-h-10 cursor-pointer flex-wrap items-baseline gap-x-2.5 rounded-lg px-2.5 py-1.5 text-sm text-ink ${
								selected ? "bg-pressed" : ""
							}`}
						>
							<span className="shrink-0 font-mono text-accent">
								/{marked(s.name, query)}
							</span>
							{s.description && (
								<span className="min-w-0 flex-1 text-muted sm:truncate">
									{s.description}
								</span>
							)}
						</div>
					);
				})}
			</div>
		);
	}
	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: not an action; it keeps focus in the box while a press picks a row.
		<div
			data-testid="skill-picker"
			onMouseDown={(e) => e.preventDefault()}
			style={style}
			className="fixed z-[900] overflow-y-auto rounded-xl border border-edge bg-overlay p-1.5 shadow-float"
		>
			{body}
		</div>,
		document.body,
	);
}

/**
 * The picked skill's input hint after `/name ` in the box (a textarea's
 * placeholder shows only while it's empty): laid over the box, the typed
 * text invisible, the hint faint. `className` matches the box's padding,
 * font and border, so the hint sits where the caret is.
 */
export function SkillHint(props: {
	text: string;
	hint?: string;
	className: string;
}) {
	if (!props.hint) return null;
	return (
		<div
			aria-hidden
			data-testid="skill-hint"
			className={`pointer-events-none absolute inset-0 overflow-hidden border border-transparent whitespace-pre-wrap break-words ${props.className}`}
		>
			<span className="invisible">{props.text}</span>
			<span className="text-faint">{props.hint}</span>
		</div>
	);
}
