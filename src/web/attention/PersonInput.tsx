import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
	type RefObject,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { Person } from "../../shared/home";
import { peopleQuery } from "../home/homeApi";
import { Avatar } from "../home/PrRow";
import {
	DEBOUNCE_MS,
	SuggestionList,
	stillComing,
	useDebounced,
	useSuggestionKeys,
} from "../home/Suggestions";
import { useMedia } from "../useMedia";

const fieldClass =
	"h-10 w-full min-w-0 rounded-md border border-line-strong bg-code px-2.5 text-sm text-ink placeholder:text-faint focus-visible:outline-2 focus-visible:outline-accent";

/**
 * "Someone else…": a login, with people suggested as you type (owner,
 * 2026-10-31: "autocomplete on github users, with users from my orgs or
 * interacting with my repos appearing first"): the viewer's orgs' members
 * and their repos' people, then GitHub's user search (the server asks it
 * from 2 characters). Arrows pick one, Enter or a click takes it; Enter
 * with none picked takes what was typed. Teams are never offered. The
 * attention set's Next line uses it (CAR-47).
 */
export function PersonInput(props: {
	value: string;
	onChange: (value: string) => void;
	onPick: (login: string) => void;
	/** Enter with no suggestion picked: what was typed (absent: nothing). */
	onSubmit?: (typed: string) => void;
	/** Escape with the list shut: done with the input. */
	onCancel?: () => void;
	autoFocus?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const listId = useId();
	const optionId = useId();
	const q = props.value.trim().replace(/^@/, "");
	const debounced = useDebounced(q, DEBOUNCE_MS);
	const people = useQuery({
		...peopleQuery(debounced),
		enabled: debounced !== "",
		placeholderData: keepPreviousData,
	});
	const data = q === "" ? undefined : people.data;
	const usable = (list: Person[] | undefined) =>
		(list ?? []).filter((p) => !p.login.includes("/"));
	const close = usable(data?.close);
	const others = usable(data?.others);
	const options = [...close, ...others];
	const loading = !!data?.pending || stillComing(q, debounced, people);
	const none = !loading && !!data && options.length === 0 && !data.error;
	const listOpen = open && q !== "" && (options.length > 0 || loading || none);
	const keys = useSuggestionKeys({
		count: options.length,
		listOpen,
		// What was typed comes first: a suggestion only once picked.
		autoSelect: false,
		onOpen: () => setOpen(true),
		onClose: () => setOpen(false),
	});
	// The list floats over the panel, never moving what a press is on its
	// way to (a click lands where its press began). With a mouse the panel
	// is a popover: the list goes under the input, or above it. On touch
	// it's a full bottom sheet that scrolls: always under the input, so
	// nothing ends up above the sheet's top where no scroll reaches.
	const floating = useMedia("(hover: hover)");
	const place = useListPlace(input, listOpen && floating);
	return (
		<div className="relative">
			<input
				ref={input}
				role="combobox"
				data-unsent="ignore"
				aria-label="Someone else"
				aria-autocomplete="list"
				aria-expanded={listOpen}
				aria-controls={listId}
				aria-activedescendant={
					listOpen && keys.current >= 0
						? `${optionId}-${keys.current}`
						: undefined
				}
				placeholder="Someone else…"
				value={props.value}
				onChange={(e) => {
					props.onChange(e.target.value);
					setOpen(true);
					keys.reset();
				}}
				onFocus={() => setOpen(true)}
				onBlur={() => setOpen(false)}
				onKeyDown={(e) => {
					if (keys.onKeyDown(e)) return;
					if (e.key === "Escape" && !listOpen && props.onCancel) {
						e.preventDefault();
						props.onCancel();
						return;
					}
					const picked = listOpen ? options[keys.current] : undefined;
					if (e.key === "Enter" && picked) {
						e.preventDefault();
						props.onPick(picked.login);
					} else if (e.key === "Enter" && props.onSubmit && q !== "") {
						e.preventDefault();
						props.onSubmit(q);
					}
				}}
				// biome-ignore lint/a11y/noAutofocus: opened to type a name.
				autoFocus={props.autoFocus}
				autoComplete="off"
				spellCheck={false}
				className={fieldClass}
			/>
			{listOpen && (
				<SuggestionList
					listId={listId}
					optionId={optionId}
					groups={[
						{ label: "People", options: close, loading },
						...(others.length > 0
							? [{ label: "GitHub", options: others }]
							: []),
					]}
					current={keys.current}
					onChoose={(p) => props.onPick(p.login)}
					onHover={keys.setActive}
					error={data?.error}
					empty="No matches"
					// With a mouse under the input, or above it when the window
					// has no room below; never past the window.
					className={
						floating
							? `absolute inset-x-0 z-50 ${place.up ? "bottom-full mb-1" : "top-full mt-1"}`
							: "absolute inset-x-0 top-full z-50 mt-1 max-h-60"
					}
					style={floating ? { maxHeight: place.max } : undefined}
					render={(p) => (
						<>
							<Avatar person={p} size={20} />
							<span className="min-w-0 flex-1 truncate">{p.login}</span>
						</>
					)}
				/>
			)}
		</div>
	);
}

/** Room below the list's input needed before it opens above it instead. */
const LIST_MIN = 160;
const LIST_MAX = 240;
const LIST_MARGIN = 8;

/**
 * Where an input's suggestion list fits in the window: under it, or above
 * it when there's more room there and too little below; its height capped
 * to the room, so it never runs past the window (it scrolls).
 */
function useListPlace(
	input: RefObject<HTMLElement | null>,
	open: boolean,
): { up: boolean; max: number } {
	const [place, setPlace] = useState({ up: false, max: LIST_MAX });
	useLayoutEffect(() => {
		if (!open) return;
		const measure = () => {
			const r = input.current?.getBoundingClientRect();
			if (!r) return;
			const below = window.innerHeight - r.bottom - LIST_MARGIN;
			const above = r.top - LIST_MARGIN;
			const up = below < LIST_MIN && above > below;
			const max = Math.max(0, Math.min(LIST_MAX, (up ? above : below) - 4));
			setPlace((p) => (p.up === up && p.max === max ? p : { up, max }));
		};
		measure();
		window.addEventListener("resize", measure);
		window.addEventListener("scroll", measure, true);
		return () => {
			window.removeEventListener("resize", measure);
			window.removeEventListener("scroll", measure, true);
		};
	}, [open, input]);
	return place;
}
