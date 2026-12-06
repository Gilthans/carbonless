/**
 * Used in (CAR-382, docs/superpowers/specs/2026-11-30-glossary-used-in-design.md):
 * the entry pane's list of the lines where its term is used, and the
 * card's "N uses" that opens it.
 */
import { AlertIcon } from "@primer/octicons-react";
import {
	type MouseEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useCodeLinkRouter } from "../../agent/useCodeLinkRouter";
import { FiligreeLabel, SMALL_FLOURISH } from "../../brand/Filigree";
import { DRAWER_PUSH } from "../../DrawerShell";
import { SkeletonBar, Spinner } from "../../Spinner";
import { Tooltip } from "../../Tooltip";
import { useMedia } from "../../useMedia";
import {
	closeGlossary,
	shownGlossaryPane,
	subscribeGlossary,
} from "../drawerStore";
import {
	placeSearch,
	placeSnippet,
	shownPlaces,
	type UsedInFile,
	type UsedInPlace,
	usedInCount,
	usedInSummary,
} from "./usedInPlaces";
import { useUsedIn } from "./useUsedIn";

/**
 * The entry whose pane should show its Used in (the card's count asked).
 * Taken by that pane as it renders, however late it mounts; dropped when
 * the panel closes or shows anything else, so it never moves a later,
 * unrelated open.
 */
let wanted: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const getWanted = () => wanted;
/** The entry whose Used in is asked for and not yet shown (tests). */
export const usedInAsked = (): string | null => wanted;
const setWanted = (next: string | null) => {
	wanted = next;
	for (const l of listeners) l();
};

subscribeGlossary(() => {
	if (wanted === null) return;
	const pane = shownGlossaryPane();
	if (pane?.kind !== "entry" || pane.id !== wanted) setWanted(null);
});

/** The count's slot: one width whatever it holds, so the header never shifts. */
const COUNT_SLOT = "flex h-10 w-20 shrink-0 items-center justify-center";

/**
 * The card's count: "7 uses", opening the entry at Used in. While unknown
 * a spinner holds its slot; when files couldn't be searched, an alert
 * (never a count, never the spinner).
 */
export function UsedInCount(props: { id: string; onOpen: () => void }) {
	const used = useUsedIn(props.id, true);
	if (used.error || (used.done && used.failed > 0)) {
		return (
			<span className={COUNT_SLOT}>
				<Tooltip content="Couldn't count the uses" describe={false}>
					{(trigger) => (
						<span
							{...trigger}
							role="img"
							tabIndex={-1}
							aria-label="Couldn't count the uses"
							data-testid="glossary-card-uses-failed"
							className="flex h-10 w-10 items-center justify-center text-bad"
						>
							<AlertIcon size={14} aria-hidden />
						</span>
					)}
				</Tooltip>
			</span>
		);
	}
	if (!used.done) {
		return (
			<span className={COUNT_SLOT} aria-busy="true">
				<Spinner
					label="Counting uses"
					size={14}
					testId="glossary-card-uses-loading"
				/>
			</span>
		);
	}
	const n = usedInCount(used.files).places;
	return (
		<span className={COUNT_SLOT}>
			<button
				type="button"
				data-testid="glossary-card-uses"
				onClick={() => {
					setWanted(props.id);
					props.onOpen();
				}}
				className="flex h-10 items-center rounded-md px-2 text-xs whitespace-nowrap text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
			>
				{n} {n === 1 ? "use" : "uses"}
			</button>
		</span>
	);
}

/** The nearest ancestor that scrolls (the panel's body), not the page behind it. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
	for (let p = el.parentElement; p; p = p.parentElement) {
		const y = getComputedStyle(p).overflowY;
		if ((y === "auto" || y === "scroll") && p.scrollHeight > p.clientHeight)
			return p;
	}
	return null;
}

/** The entry pane's Used in section. */
export function UsedInSection(props: { id: string }) {
	const used = useUsedIn(props.id, true);
	const heading = useId();
	const box = useRef<HTMLElement>(null);
	const asked = useSyncExternalStore(subscribe, getWanted, getWanted);
	// Taken as it renders: the card's click asked for this entry's Used in.
	const scroll = useRef(false);
	if (asked === props.id) {
		wanted = null;
		scroll.current = true;
	}
	useEffect(() => {
		if (!scroll.current) return;
		scroll.current = false;
		const el = box.current;
		const scroller = el && scrollerOf(el);
		if (!el || !scroller) return;
		scroller.scrollTop +=
			el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
	});
	const count = usedInCount(used.files);
	let status: ReactNode;
	if (used.error) {
		status = (
			<p
				role="alert"
				data-testid="used-in-error"
				className="flex items-center gap-1 text-xs text-bad"
			>
				<AlertIcon size={12} aria-hidden />
				Couldn't read the review
			</p>
		);
	} else if (!used.done) {
		status = (
			<Spinner label="Searching for uses" testId="used-in-searching">
				<span className="text-xs">
					Searching…
					{count.places > 0 &&
						` ${count.places} ${count.places === 1 ? "place" : "places"} so far`}
				</span>
			</Spinner>
		);
	} else if (count.places > 0) {
		status = (
			<span data-testid="used-in-summary" className="text-xs text-muted">
				{usedInSummary(count)}
			</span>
		);
	} else if (used.failed === 0) {
		status = (
			<span data-testid="used-in-none" className="text-xs text-muted">
				Not in this diff
			</span>
		);
	}
	const busy = !used.done && !used.error;
	return (
		<section
			ref={box}
			aria-labelledby={heading}
			aria-busy={busy || undefined}
			data-testid="glossary-used-in"
			className="grid gap-1.5 border-t border-line pt-3"
		>
			<h3
				id={heading}
				className="text-xs font-semibold tracking-wider text-label uppercase"
			>
				{/* Filigree (CAR-390): small, as the panel is narrow; the
				    flourishes are hidden, so the heading's name stays "Used in".
				    The same heading frames the loading state: nothing moves. */}
				<FiligreeLabel label="Used in" size={SMALL_FLOURISH} />
			</h3>
			{status}
			{used.done && used.failed > 0 && (
				<p
					role="alert"
					data-testid="used-in-failed"
					className="flex flex-wrap items-center gap-1 text-xs text-bad"
				>
					<AlertIcon size={12} aria-hidden />
					<button
						type="button"
						onClick={used.retry}
						className="flex h-10 items-center rounded-md px-1 hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
					>
						{used.failed} {used.failed === 1 ? "file" : "files"} couldn't be
						searched · Retry
					</button>
				</p>
			)}
			{used.files.map((f) => (
				<FilePlaces key={f.index} file={f} done={used.done} from={used.from} />
			))}
			{busy && (
				<div aria-hidden className="grid gap-2 py-1">
					<SkeletonBar className="w-3/4" />
					<SkeletonBar className="w-1/2" />
				</div>
			)}
		</section>
	);
}

function FilePlaces(props: {
	file: UsedInFile;
	done: boolean;
	from: number | undefined;
}) {
	const { file } = props;
	const [expanded, setExpanded] = useState(false);
	const { shown, more } = shownPlaces(file, expanded);
	return (
		<div
			data-testid="used-in-file"
			data-path={file.path}
			data-gone={file.gone || undefined}
			className="grid gap-1"
		>
			<div className="flex min-w-0 items-center gap-1.5 pt-1 font-mono text-xs font-semibold text-ink-soft">
				<span className="min-w-0 truncate">{file.path}</span>
				{props.done && (
					<span className="ml-auto shrink-0 font-sans font-normal text-faint">
						{file.places.length}
					</span>
				)}
			</div>
			{shown.map((p) => (
				<PlaceRow
					key={`${p.side}:${p.line}`}
					file={file}
					place={p}
					from={props.from}
				/>
			))}
			{more > 0 && (
				<button
					type="button"
					data-testid="used-in-more"
					onClick={() => setExpanded(true)}
					className="flex h-10 w-fit items-center rounded-md px-2 text-xs text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					+{more} more
				</button>
			)}
		</div>
	);
}

const ROW =
	"flex min-h-10 min-w-0 items-center gap-2 rounded-md px-2 font-mono text-xs text-code-ink";

function PlaceRow(props: {
	file: UsedInFile;
	place: UsedInPlace;
	from: number | undefined;
}) {
	const { file, place } = props;
	const links = useCodeLinkRouter();
	const beside = useMedia(DRAWER_PUSH);
	const removed = place.side === "LEFT";
	// The since view's compared patch set's head: a line only it had lands
	// as a moved line on it (earlierRow).
	const comparedHead =
		props.from === undefined
			? undefined
			: links.patchsets.find((p) => p.number === props.from)?.head;
	const search = placeSearch(file, place, comparedHead);
	const href = search ? links.href(search) : "";
	const click = (e: MouseEvent<HTMLAnchorElement>) => {
		if (!search) return;
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
			return;
		e.preventDefault();
		links.go(search);
		// A panel over the page (a phone, a narrow desktop) gives way to the
		// line; one beside it stays (CAR-357's rule).
		if (!beside) closeGlossary();
	};
	const snippet = placeSnippet(place);
	const body = (
		<>
			<span className="min-w-7 shrink-0 text-right text-faint tabular-nums">
				{place.shown}
			</span>
			<span
				aria-hidden
				data-testid={removed ? "used-in-removed" : undefined}
				className="w-2.5 shrink-0 text-del-ink"
			>
				{removed ? "−" : ""}
			</span>
			{removed && <span className="sr-only">removed</span>}
			<span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">
				{marked(snippet.text, snippet.marks)}
			</span>
		</>
	);
	const data = {
		"data-testid": "used-in-row",
		"data-side": place.side,
		"data-line": place.shown,
	};
	if (!href)
		return (
			<div {...data} className={`${ROW} ${removed ? "bg-del" : "bg-code"}`}>
				{body}
			</div>
		);
	return (
		<a
			{...data}
			href={href}
			onClick={click}
			className={`${ROW} hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${removed ? "bg-del" : "bg-code"}`}
		>
			{body}
		</a>
	);
}

/** The text with its matches in <mark> (React text: never parsed as HTML). */
function marked(
	text: string,
	marks: readonly { from: number; to: number }[],
): ReactNode[] {
	const out: ReactNode[] = [];
	let at = 0;
	for (const m of marks) {
		if (m.from > at) out.push(text.slice(at, m.from));
		out.push(
			<mark key={m.from} className="rounded-sm bg-accent/25 px-px text-ink">
				{text.slice(m.from, m.to)}
			</mark>,
		);
		at = m.to;
	}
	if (at < text.length) out.push(text.slice(at));
	return out;
}
