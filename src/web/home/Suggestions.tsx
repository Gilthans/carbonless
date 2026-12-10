import {
	type CSSProperties,
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
	useEffect,
	useState,
} from "react";
import { Calavera } from "../brand/Calavera";
import { SpinnerIcon } from "../Spinner";

/** A labelled group of a combobox's suggestions. */
export interface SuggestionGroup<T> {
	label: string;
	options: T[];
	/** Still coming from GitHub: the heading spins over what's known. */
	loading?: boolean;
}

/** How long typing rests before the server is asked. */
export const DEBOUNCE_MS = 150;

export function useDebounced<T>(value: T, ms: number): T {
	const [out, setOut] = useState(value);
	useEffect(() => {
		const t = setTimeout(() => setOut(value), ms);
		return () => clearTimeout(t);
	}, [value, ms]);
	return out;
}

/**
 * A combobox's highlight over `count` options: arrows move it (and open
 * the list), Escape closes an open list. With `autoSelect` the first
 * option is highlighted until the arrows say otherwise; without, none is
 * (-1), so Enter can take what was typed.
 */
export function useSuggestionKeys(props: {
	count: number;
	listOpen: boolean;
	autoSelect?: boolean;
	onOpen: () => void;
	onClose: () => void;
}) {
	const { count, listOpen } = props;
	const [active, setActive] = useState<number | null>(null);
	const current =
		count === 0
			? -1
			: active === null
				? props.autoSelect === false
					? -1
					: 0
				: Math.min(active, count - 1);
	/** True when it handled the key. */
	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): boolean => {
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			if (count === 0) return false;
			e.preventDefault();
			props.onOpen();
			const down = e.key === "ArrowDown";
			if (current === -1) setActive(down ? 0 : count - 1);
			else setActive((current + (down ? 1 : -1) + count) % count);
			return true;
		}
		if (e.key === "Escape" && listOpen) {
			e.preventDefault();
			e.stopPropagation();
			props.onClose();
			return true;
		}
		return false;
	};
	return {
		current,
		/** Highlights option `i` (a hover). */
		setActive,
		/** Back to the default highlight (the input changed). */
		reset: () => setActive(null),
		onKeyDown,
	};
}

/**
 * Whether the suggestions for what's typed now are still on their way:
 * the debounce hasn't caught up, or its first answer isn't in (an older
 * text's answer shows meanwhile).
 */
export function stillComing(
	q: string,
	debounced: string,
	query: { isPlaceholderData: boolean; isFetching: boolean; data?: unknown },
): boolean {
	return (
		q !== "" &&
		(q !== debounced ||
			query.isPlaceholderData ||
			(query.isFetching && query.data === undefined))
	);
}

/** A click the browser opens elsewhere (a modifier or another button). */
const newTabClick = (e: MouseEvent): boolean =>
	e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;

/**
 * The listbox of a combobox's suggestions, in groups with a spinner on
 * the ones still loading. The options' ids are `${optionId}-${i}`, `i`
 * counting across groups (the input's aria-activedescendant). A press in
 * it keeps focus in the input.
 */
export function SuggestionList<T>(props: {
	listId: string;
	optionId: string;
	groups: SuggestionGroup<T>[];
	current: number;
	onChoose: (option: T) => void;
	onHover: (i: number) => void;
	render: (option: T, selected: boolean) => ReactNode;
	/**
	 * Where an option leads, when it opens a page: it is then a real link,
	 * so a middle, Ctrl/Cmd or Shift click (and the context menu) opens it
	 * in a new tab, while a plain click still goes through `onChoose`.
	 */
	href?: (option: T) => string | undefined;
	/** Said above the options (a failed GitHub search). */
	error?: string;
	/**
	 * Said when every group has loaded and none has an option: an empty
	 * answer never looks like one still loading (owner, 2026-11-01).
	 */
	empty?: string;
	/** Inside a frame of its own (a picker): no border, shadow or scroll of its own. */
	bare?: boolean;
	className?: string;
	style?: CSSProperties;
}) {
	let index = -1;
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: not an action; it keeps focus in the box while a click picks an option.
		<div
			onMouseDown={(e) => e.preventDefault()}
			style={props.style}
			className={`${props.bare ? "" : "max-h-[70dvh] overflow-y-auto rounded-xl border border-edge bg-overlay p-1.5 shadow-float"} ${props.className ?? ""}`}
		>
			{props.error && (
				<p role="alert" className="px-2.5 py-1.5 text-sm text-warn">
					{props.error}
				</p>
			)}
			{props.empty &&
				!props.error &&
				props.groups.every((g) => !g.loading && g.options.length === 0) && (
					<p
						data-testid="suggestions-empty"
						className="flex items-center gap-3 px-2.5 py-1.5 text-sm text-muted"
					>
						<Calavera size={44} />
						{props.empty}
					</p>
				)}
			<div id={props.listId} role="listbox" aria-label="Suggestions">
				{props.groups.map((g, gi) => {
					const labelId = `${props.listId}-g${gi}`;
					return (
						// biome-ignore lint/a11y/useSemanticElements: a listbox's group of options; a fieldset holds form controls.
						<div
							key={g.label}
							role="group"
							aria-labelledby={labelId}
							aria-busy={!!g.loading}
						>
							<div className="flex items-center gap-1.5 px-2.5 pt-1.5 pb-1 text-xs font-bold tracking-[0.12em] text-faint uppercase">
								<span id={labelId} className="min-w-0 truncate">
									{g.label}
								</span>
								{g.loading && <SpinnerIcon size={12} />}
							</div>
							{g.options.map((option) => {
								index++;
								const i = index;
								const selected = i === props.current;
								const href = props.href?.(option);
								const common = {
									id: `${props.optionId}-${i}`,
									onMouseEnter: () => props.onHover(i),
									className: `flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm text-ink ${
										selected ? "bg-pressed" : ""
									}`,
								} as const;
								if (href !== undefined) {
									return (
										<a
											key={i}
											{...common}
											role="option"
											aria-selected={selected}
											tabIndex={-1}
											href={href}
											onClick={(e) => {
												// The browser's own: a new tab or window, a download.
												if (newTabClick(e)) return;
												e.preventDefault();
												props.onChoose(option);
											}}
										>
											{props.render(option, selected)}
										</a>
									);
								}
								return (
									<div
										key={i}
										{...common}
										role="option"
										aria-selected={selected}
										tabIndex={-1}
										onClick={() => props.onChoose(option)}
										onKeyDown={() => {}}
									>
										{props.render(option, selected)}
									</div>
								);
							})}
						</div>
					);
				})}
			</div>
		</div>
	);
}
