/**
 * Used in (CAR-382, docs/superpowers/specs/2026-11-30-glossary-used-in-design.md):
 * the entry pane's list of the lines where its term is used, and the
 * card's "N uses" that opens it.
 */
import {
	AlertIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	FileIcon,
	FoldIcon,
	UnfoldIcon,
} from "@primer/octicons-react";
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
import { ClippedFade, usePinnedRight } from "../../pinnedRight";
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
	// Which files are open (QA round 1): all closed for a new entry; Open
	// all / Close all set every file, a file's own header flips it. Open
	// all also opens the files still to come.
	const [folds, setFolds] = useState<Folds>(() => closedFolds(props.id));
	const shownFolds = folds.id === props.id ? folds : closedFolds(props.id);
	if (shownFolds !== folds) setFolds(shownFolds);
	// By path, never index: after a refresh an index can be another file.
	const isOpen = (path: string) =>
		shownFolds.all !== shownFolds.flipped.has(path);
	const allOpen =
		used.files.length > 0 && used.files.every((f) => isOpen(f.path));
	const toggle = (path: string) =>
		setFolds((f) => {
			const flipped = new Set(f.flipped);
			if (!flipped.delete(path)) flipped.add(path);
			return { ...f, flipped };
		});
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
			<div className="flex min-h-10 items-center gap-2">
				<div className="min-w-0 flex-1">{status}</div>
				{used.files.length > 0 && (
					<OpenAll
						allOpen={allOpen}
						onClick={() =>
							setFolds({ id: props.id, all: !allOpen, flipped: new Set() })
						}
					/>
				)}
			</div>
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
				<FilePlaces
					// Per entry and path: a file's "+N more" never carries over to
					// another entry's list, or to another file at its index.
					key={`${props.id}\0${f.path}`}
					file={f}
					done={used.done}
					from={used.from}
					open={isOpen(f.path)}
					onToggle={() => toggle(f.path)}
				/>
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

/** Which files are open: `all` (Open all) but the `flipped` ones. */
interface Folds {
	id: string;
	all: boolean;
	/** The flipped files' paths. */
	flipped: ReadonlySet<string>;
}
const closedFolds = (id: string): Folds => ({
	id,
	all: false,
	flipped: new Set(),
});

/** One button under the heading: Open all, or Close all once every file is open. */
function OpenAll(props: { allOpen: boolean; onClick: () => void }) {
	const label = props.allOpen ? "Close all" : "Open all";
	const Icon = props.allOpen ? FoldIcon : UnfoldIcon;
	return (
		<Tooltip content={label}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					aria-label={label}
					data-testid="used-in-open-all"
					onClick={props.onClick}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none"
				>
					<Icon size={16} aria-hidden />
				</button>
			)}
		</Tooltip>
	);
}

function FilePlaces(props: {
	file: UsedInFile;
	done: boolean;
	from: number | undefined;
	open: boolean;
	onToggle: () => void;
}) {
	const { file } = props;
	const [expanded, setExpanded] = useState(false);
	const { shown, more } = shownPlaces(file, expanded);
	const list = useId();
	const down = useRef<PointerStart | null>(null);
	const Chevron = props.open ? ChevronDownIcon : ChevronRightIcon;
	return (
		<div
			data-testid="used-in-file"
			data-path={file.path}
			data-gone={file.gone || undefined}
			data-open={props.open || undefined}
			className="grid overflow-hidden rounded-md border border-line"
		>
			{/* The file's header band: set apart from its rows (a band, an
			    icon, the path in semibold, a border under it when open). A
			    click anywhere on it toggles; a wheel or a touch pan over the
			    path scrolls it (the platform cancels the click of a touch that
			    pans, so a touch's click is always a tap). A mouse drag that
			    selects the path, or moves the pointer, isn't a click to toggle
			    (headerClick). The chevron is the control keyboards and screen
			    readers use. */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer convenience; the chevron button is the control. */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the chevron button takes the keys. */}
			<div
				data-testid="used-in-file-header"
				onPointerDown={(e) => {
					down.current = {
						x: e.clientX,
						y: e.clientY,
						mouse: e.pointerType === "mouse",
					};
				}}
				onPointerCancel={() => {
					down.current = null;
				}}
				onClick={(e) => {
					if (headerClick(e, down.current)) props.onToggle();
				}}
				className={`group flex min-h-10 min-w-0 cursor-pointer items-center gap-0.5 bg-band pr-2 text-xs text-ink-soft hover:bg-overlay ${props.open ? "border-b border-line" : ""}`}
			>
				<button
					type="button"
					data-testid="used-in-file-toggle"
					// The count reads as places ("a.ts 2 places"), not a bare number.
					aria-label={
						props.done
							? `${file.path} ${file.places.length} ${file.places.length === 1 ? "place" : "places"}`
							: file.path
					}
					aria-expanded={props.open}
					aria-controls={props.open ? list : undefined}
					onClick={(e) => {
						e.stopPropagation();
						props.onToggle();
					}}
					className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
				>
					<Chevron size={14} aria-hidden />
				</button>
				<FileIcon size={14} aria-hidden className="mr-1 shrink-0 text-muted" />
				<HeaderPath path={file.path} />
				{props.done && (
					<span
						data-testid="used-in-file-count"
						className="ml-auto shrink-0 pl-2 text-faint tabular-nums"
					>
						{file.places.length}
					</span>
				)}
			</div>
			{props.open && (
				<div id={list} className="grid gap-px py-1 pr-1 pl-5">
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
			)}
		</div>
	);
}

/** How far a pointer may move between down and up and still click. */
const CLICK_SLOP = 4;

/** Where the last pointer on a file header went down, and whether a mouse. */
interface PointerStart {
	x: number;
	y: number;
	mouse: boolean;
}

/**
 * Whether a click on a file header toggles it. A mouse's click doesn't when
 * it ends a drag selecting the path (a selection inside the header), or
 * when the pointer moved more than CLICK_SLOP since it went down. A touch's
 * click always does: the platform cancels a pan's click, and a tap's own
 * point may be adjusted or a long press may have left a selection.
 */
function headerClick(
	e: MouseEvent<HTMLElement>,
	down: PointerStart | null,
): boolean {
	if (!down?.mouse) return true;
	const selection = window.getSelection();
	if (
		selection &&
		!selection.isCollapsed &&
		selection.anchorNode &&
		e.currentTarget.contains(selection.anchorNode)
	)
		return false;
	return Math.hypot(e.clientX - down.x, e.clientY - down.y) <= CLICK_SLOP;
}

/**
 * A file header's path: its own horizontal scroller, starting scrolled to
 * the right so the file name shows (as the file headers' path does).
 */
function HeaderPath(props: { path: string }) {
	const { box, inner, clipped, onScroll } = usePinnedRight(props.path);
	return (
		<div className="relative min-w-0 flex-1">
			{/* biome-ignore lint/a11y/useSemanticElements: a named group; a fieldset is for form controls, not a path. */}
			<div
				ref={box}
				role="group"
				aria-label={`Path: ${props.path}`}
				// A scroll box must be reachable by keyboard to scroll it (WCAG 2.1.1).
				// biome-ignore lint/a11y/noNoninteractiveTabindex: see above.
				tabIndex={0}
				data-testid="used-in-file-path"
				onScroll={onScroll}
				className="overflow-x-auto rounded font-mono font-semibold whitespace-nowrap [scrollbar-width:thin] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
			>
				<span ref={inner} className="inline-block py-1">
					{props.path}
				</span>
			</div>
			<ClippedFade
				clipped={clipped}
				fade="from-band group-hover:from-overlay"
				text="text-xs"
				testId="used-in-path-fade"
			/>
		</div>
	);
}

/** A row's tone: its line's on the diff (DiffBody's ROW_BG and SIGN_COLOR). */
const KIND_BG: Record<UsedInPlace["kind"], string> = {
	add: "bg-add",
	del: "bg-del",
	context: "bg-code",
};
const KIND_SIGN: Record<UsedInPlace["kind"], string> = {
	add: "+",
	del: "−",
	context: "",
};
const KIND_INK: Record<UsedInPlace["kind"], string> = {
	add: "text-add-ink",
	del: "text-del-ink",
	context: "text-faint",
};
const KIND_NAME: Record<UsedInPlace["kind"], string> = {
	add: "added",
	del: "removed",
	context: "",
};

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
				data-testid={place.kind === "del" ? "used-in-removed" : undefined}
				className={`w-2.5 shrink-0 ${KIND_INK[place.kind]}`}
			>
				{KIND_SIGN[place.kind]}
			</span>
			{KIND_NAME[place.kind] && (
				<span className="sr-only">{KIND_NAME[place.kind]}</span>
			)}
			<span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">
				{marked(snippet.text, snippet.marks)}
			</span>
		</>
	);
	const data = {
		"data-testid": "used-in-row",
		"data-side": place.side,
		"data-line": place.shown,
		"data-kind": place.kind,
	};
	if (!href)
		return (
			<div {...data} className={`${ROW} ${KIND_BG[place.kind]}`}>
				{body}
			</div>
		);
	return (
		<a
			{...data}
			href={href}
			onClick={click}
			className={`${ROW} hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${KIND_BG[place.kind]}`}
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
