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
import { DRAWER_PUSH } from "../../DrawerShell";
import type { FilesSearch } from "../../files/landing";
import { SkeletonBar, Spinner } from "../../Spinner";
import { useMedia } from "../../useMedia";
import { closeGlossary } from "../drawerStore";
import {
	placeSnippet,
	shownPlaces,
	type UsedInFile,
	type UsedInPlace,
	usedInCount,
	usedInSummary,
} from "./usedInPlaces";
import { useUsedIn } from "./useUsedIn";

/** The entry whose pane should show its Used in (the card's count asked). */
let wanted: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
const getWanted = () => wanted;
const setWanted = (next: string | null) => {
	wanted = next;
	for (const l of listeners) l();
};

/** The card's count: "7 uses", opening the entry at Used in; none until known. */
export function UsedInCount(props: { id: string; onOpen: () => void }) {
	const used = useUsedIn(props.id, true);
	if (!used.done || used.failed > 0) return null;
	const n = usedInCount(used.files).places;
	return (
		<button
			type="button"
			data-testid="glossary-card-uses"
			onClick={() => {
				setWanted(props.id);
				props.onOpen();
			}}
			className="flex h-10 shrink-0 items-center rounded-md px-2 text-xs whitespace-nowrap text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
		>
			{n} {n === 1 ? "use" : "uses"}
		</button>
	);
}

/** The entry pane's Used in section. */
export function UsedInSection(props: { id: string }) {
	const used = useUsedIn(props.id, true);
	const heading = useId();
	const box = useRef<HTMLElement>(null);
	const asked = useSyncExternalStore(subscribe, getWanted, getWanted);
	useEffect(() => {
		if (asked !== props.id) return;
		setWanted(null);
		box.current?.scrollIntoView({ block: "start" });
	}, [asked, props.id]);
	const count = usedInCount(used.files);
	let status: ReactNode;
	if (!used.done) {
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
	return (
		<section
			ref={box}
			aria-labelledby={heading}
			aria-busy={!used.done || undefined}
			data-testid="glossary-used-in"
			className="grid scroll-mt-2 gap-1.5 border-t border-line pt-3"
		>
			<h3
				id={heading}
				className="text-xs font-semibold tracking-wider text-label uppercase"
			>
				Used in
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
				<FilePlaces key={f.index} file={f} done={used.done} />
			))}
			{!used.done && (
				<div aria-hidden className="grid gap-2 py-1">
					<SkeletonBar className="w-3/4" />
					<SkeletonBar className="w-1/2" />
				</div>
			)}
		</section>
	);
}

function FilePlaces(props: { file: UsedInFile; done: boolean }) {
	const { file } = props;
	const [expanded, setExpanded] = useState(false);
	const { shown, more } = shownPlaces(file, expanded);
	return (
		<div
			data-testid="used-in-file"
			data-path={file.path}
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
				<PlaceRow key={`${p.side}:${p.line}`} path={file.path} place={p} />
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

function PlaceRow(props: { path: string; place: UsedInPlace }) {
	const { place } = props;
	const links = useCodeLinkRouter();
	const beside = useMedia(DRAWER_PUSH);
	const removed = place.side === "LEFT";
	// The comparison on screen: Files changed keeps it when the address
	// names none (comparison.ts), as a definition's file link does.
	const search: FilesSearch = {
		path: props.path,
		line: place.line,
		side: place.side,
	};
	const href = links.href(search);
	const click = (e: MouseEvent<HTMLAnchorElement>) => {
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
			return;
		e.preventDefault();
		links.go(search);
		// A panel over the page (a phone, a narrow desktop) gives way to the
		// line; one beside it stays (CAR-357's rule).
		if (!beside) closeGlossary();
	};
	const snippet = placeSnippet(place);
	return (
		<a
			href={href || undefined}
			onClick={href ? click : undefined}
			data-testid="used-in-row"
			data-side={place.side}
			data-line={place.line}
			aria-label={`${props.path}:${place.line}${removed ? " (removed)" : ""}`}
			className={`flex min-h-10 min-w-0 items-center gap-2 rounded-md px-2 font-mono text-xs text-code-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${removed ? "bg-del" : "bg-code"}`}
		>
			<span className="min-w-7 shrink-0 text-right text-faint tabular-nums">
				{place.line}
			</span>
			<span
				aria-hidden
				data-testid={removed ? "used-in-removed" : undefined}
				className="w-2.5 shrink-0 text-del-ink"
			>
				{removed ? "−" : ""}
			</span>
			<span className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">
				{marked(snippet.text, snippet.marks)}
			</span>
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
