import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { ImageRegion } from "../../../../shared/imageRegion";
import type { ReviewThread } from "../../../../shared/types";
import {
	closeAgentComposer,
	moveAgentComposer,
} from "../../../agent/askAgentAction";
import type { Picking } from "../../../threads/NewThread";
import {
	closeComposer,
	moveComposer,
	openComposer,
} from "../../../threads/newThreads";
import { useThreadWriter } from "../../../threads/threadWrites";
import { useResolveCollapse } from "../../resolveCollapse";
import { stickyBottom } from "../../scrollAnchor";
import type { CodeSpan } from "../../selectionActions";
import {
	REVIEWER_INPUT,
	type ThreadFocus,
	threadFocus,
	useFocusAmong,
} from "../../threadFocus";
import {
	agentKey,
	commentOff,
	draftKey,
	drawnOn,
	type ImageRegions,
	numberRegions,
	type RegionThread,
	type RegionView,
} from "./regions";

/**
 * A file's comments over its image (CAR-165): which are drawn as bubbles
 * (the rest stay in the file's list), which bubbles are open, and the one
 * comment being started: Comment opens its composer under the toolbar and
 * waits for a box, or for its text (then it is on the whole file).
 */

/** A jump whose card is in the file's list while its image is on its way. */
interface Landed {
	focus: ThreadFocus;
	/** The reviewer did something since. */
	acted: () => boolean;
	stop: () => void;
}

/** Watches for what the reviewer does, only until they do or `stop`. */
function waitLanded(focus: ThreadFocus): Landed {
	let acted = false;
	const stop = () => {
		for (const e of REVIEWER_INPUT) window.removeEventListener(e, act, true);
	};
	const act = () => {
		acted = true;
		stop();
	};
	for (const e of REVIEWER_INPUT)
		window.addEventListener(e, act, { capture: true, passive: true });
	return { focus, acted: () => acted, stop };
}

// The bubbles opened or closed by hand, by box key: for the page's life,
// nothing stored. One not touched is open unless resolved.
let touched: ReadonlyMap<string, boolean> = new Map();
const listeners = new Set<() => void>();
const setTouched = (key: string, open: boolean) => {
	if (touched.get(key) === open) return;
	touched = new Map(touched).set(key, open);
	for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};
/** A comment or an agent question being written on the file or a box of it. */
export interface Written {
	kind: "comment" | "agent";
	id: string;
	span: CodeSpan;
	text: string;
	sending: boolean;
}

export interface RegionComments {
	regions: ImageRegions;
	/** Whether a thread's (or, by agentKey, an agent conversation's) comment is over the image, so not in the file's list. */
	drawn: (key: string) => boolean;
	/** Whether the image draws the box of a comment being written. */
	boxed: (region: ImageRegion) => boolean;
	/** The region threads' numbers, for the list's chips. */
	numbered: ReadonlyMap<string, RegionThread>;
	/** Where to draw a card: its bubble, or the toolbar's place ("bar"). */
	slots: ReadonlyMap<string, HTMLElement>;
	/** Comment pressed anywhere on the file: false when no image is drawn (a plain file comment then). */
	start: () => boolean;
	/** Opens a drawn comment's bubble and focuses it (the file's bubble, with all it counts over the image). */
	show: (key: string) => void;
	/** For the composer of `id`, while its box is being picked. */
	picking: (id: string) => Picking | undefined;
	/** A comment being written that belongs under the toolbar. */
	inBar: (w: Written) => boolean;
	/** Resolve pressed in a bubble. */
	onResolved: (thread: ReviewThread, from: Element) => void;
}

export function useRegionComments(args: {
	/** The file's section. */
	section: React.RefObject<HTMLElement | null>;
	/** The file comments' threads, as the file's list has them. */
	threads: readonly ReviewThread[];
	/** The agent conversations its list has, open, asked on a box. */
	asked: readonly { id: string; region: ImageRegion }[];
	written: readonly Written[];
	commits: ImageRegions["commits"];
	/** The whole file's span, and whether a comment can start on it. */
	comment: {
		span: CodeSpan;
		ok: true | string;
		loaded: boolean;
		failed?: boolean;
	};
	/** The head on screen: what a new comment goes on. */
	head: string;
}): RegionComments {
	const { section, threads, asked, written, commits, comment, head } = args;
	const writer = useThreadWriter();
	const [view, setView] = useState<RegionView | null>(null);
	const [hidden, setHidden] = useState(false);
	const [pickingId, setPickingId] = useState<string | null>(null);
	const [order, setOrder] = useState<readonly string[]>([]);
	const [reveal, setReveal] = useState<string | null>(null);
	const [slots, setSlots] = useState<ReadonlyMap<string, HTMLElement>>(
		() => new Map(),
	);
	const byHand = useSyncExternalStore(
		subscribe,
		() => touched,
		() => touched,
	);
	const button = useRef<HTMLButtonElement>(null);

	const regionThreads = numberRegions(threads, {
		commits,
		shown: view?.shown ?? ["old", "new"],
	});
	const isDrawn = (r: ImageRegion) => drawnOn(r, commits, view) !== null;
	const drawn = new Set([
		...regionThreads.filter((t) => isDrawn(t.region)).map((t) => t.id),
		...asked.filter((a) => isDrawn(a.region)).map((a) => agentKey(a.id)),
	]);
	// An image is on screen, or on its way: comments start on it. One with
	// no size of its own (some SVGs) has no pixels to pick.
	const pickable =
		view !== null &&
		(!view.ready || view.shown.some((s) => view.sizes[s] !== undefined));
	const picked = written.find((w) => w.id === pickingId && !w.sending);
	const picking = pickable && picked !== undefined;
	const boxed = (w: Written) =>
		w.span.region !== undefined && isDrawn(w.span.region);

	const openKeys = [
		...regionThreads.map((t) => ({ key: t.id, open: !t.resolved })),
		...asked.map((a) => ({ key: agentKey(a.id), open: true })),
	]
		.filter(({ key, open }) => drawn.has(key) && (byHand.get(key) ?? open))
		.map(({ key }) => key);
	const drafts = written.flatMap((w) =>
		w.span.region
			? [{ id: w.id, region: w.span.region, sending: w.sending }]
			: [],
	);
	const all = [...openKeys, ...drafts.map((d) => draftKey(d.id))];
	// The last opened or focused on top; the others in their own order.
	const open = [
		...all.filter((k) => !order.includes(k)),
		...order.filter((k) => all.includes(k)),
	];
	// Posted or asked: it is one of the comments hidden, so they show.
	const sending = drafts.filter((d) => d.sending).map((d) => d.id);
	const wasSending = useRef<readonly string[]>([]);
	useEffect(() => {
		if (sending.some((id) => !wasSending.current.includes(id)))
			setHidden(false);
		wasSending.current = sending;
	});
	const raise = (key: string) =>
		setOrder((o) =>
			o.at(-1) === key ? o : [...o.filter((k) => k !== key), key],
		);

	// Focus that waits for what it goes to: a bubble opened, a badge.
	const focusNext = useRef<{ bubble: string } | { badge: string } | null>(null);
	useLayoutEffect(() => {
		const f = focusNext.current;
		if (!f) return;
		const el = section.current?.querySelector<HTMLElement>(
			"bubble" in f
				? `[data-bubble-key="${CSS.escape(f.bubble)}"]`
				: `[data-region-key="${CSS.escape(f.badge)}"] button`,
		);
		if (!el) return;
		focusNext.current = null;
		el.focus({ preventScroll: true });
		el.scrollIntoView?.({ block: "nearest" });
	});
	const openBubble = (key: string, focus: boolean) => {
		setHidden(false);
		setTouched(key, true);
		raise(key);
		setReveal(key);
		if (focus) focusNext.current = { bubble: key };
	};
	const closeBubble = (key: string) => {
		setTouched(key, false);
		focusNext.current = { badge: key };
	};
	// A thread link, the Threads tab, a citation: its bubble opens; the
	// card takes the request once it is there (threadFocus).
	useFocusAmong(
		(id) => drawn.has(id) || drawn.has(agentKey(id)),
		(f) => openBubble(drawn.has(f.id) ? f.id : agentKey(f.id), false),
	);

	// Asked for while its image was still on its way: its card in the
	// file's list took the request. Once the image draws it, the card is
	// gone, however long that took: the bubble opens, and is brought into
	// view unless the reviewer did something since.
	const landed = useRef<Landed | null>(null);
	useFocusAmong(
		(id) =>
			!drawn.has(id) &&
			!drawn.has(agentKey(id)) &&
			(regionThreads.some((t) => t.id === id) ||
				asked.some((a) => a.id === id)),
		(focus) => {
			landed.current?.stop();
			landed.current = waitLanded(focus);
		},
	);
	useEffect(() => () => landed.current?.stop(), []);
	useEffect(() => {
		const l = landed.current;
		if (!l) return;
		const key = [l.focus.id, agentKey(l.focus.id)].find((k) => drawn.has(k));
		if (key === undefined) return;
		landed.current = null;
		l.stop();
		// Asked for something else since, or went elsewhere.
		if (threadFocus.latest() !== l.focus.seq) return;
		const acted = l.acted() || threadFocus.left(l.focus.seq);
		// Its card gone from the list, the request may be back (threadFocus,
		// for a few seconds): the bubble's card would scroll to itself.
		if (acted) threadFocus.cancel();
		else if (threadFocus.get()) return;
		openBubble(key, false);
		if (!acted) threadFocus.request(l.focus);
	});

	// Resolve closes the bubble to its badge, as a line's thread to its
	// bubble: kept open with unsent text, open again when GitHub refuses.
	const collapse = useResolveCollapse<string>(threads, {
		open: (key) => setTouched(key, true),
		close: (key) => setTouched(key, false),
		focus: (key) => {
			focusNext.current = { badge: key };
		},
		element: () => null,
	});

	/**
	 * The page after a composer came or went above the image: the image
	 * stays where it was (when `keep`), and enough of it is in sight.
	 */
	const settle = (keep: boolean) => {
		const stage = () =>
			section.current?.querySelector<HTMLElement>(
				'[data-testid="image-stage"]',
			);
		const was = stage()?.getBoundingClientRect().top;
		const root = document.documentElement;
		const anchor = root.style.overflowAnchor;
		root.style.overflowAnchor = "none";
		requestAnimationFrame(() => {
			root.style.overflowAnchor = anchor;
			const el = stage();
			if (!el || was === undefined) return;
			if (keep) window.scrollBy(0, el.getBoundingClientRect().top - was);
			const r = el.getBoundingClientRect();
			const bar = stickyBottom(el);
			const seen =
				Math.min(r.bottom, window.innerHeight) - Math.max(r.top, bar);
			if (seen < Math.min(r.height, 120)) window.scrollBy(0, r.top - bar - 8);
			// The comment being written, all of it (its buttons too).
			document.activeElement
				?.closest('[data-testid="image-bubble"]')
				?.scrollIntoView?.({ block: "nearest" });
		});
	};
	/** The image runs up under the toolbar pinned over it. */
	const pinned = () => {
		const stage = section.current?.querySelector('[data-testid="image-stage"]');
		return !!stage && stage.getBoundingClientRect().top < stickyBottom(stage);
	};
	const pick = (id: string) => {
		setPickingId(id);
		button.current?.focus({ preventScroll: true });
	};
	const move = (
		w: Written,
		region: ImageRegion | undefined,
		focus: boolean,
	) => {
		const { region: _, ...rest } = w.span;
		const span: CodeSpan = { ...rest, ...(region ? { region } : {}) };
		if (w.kind === "agent") moveAgentComposer(w.id, span, focus);
		else {
			writer.drafts.setNewRegion(w.id, region);
			moveComposer(w.id, span, focus);
		}
	};
	/** Picking ends: with nothing typed, so does the comment. */
	const stopPicking = () => {
		setPickingId(null);
		if (!picked || picked.text.trim()) return;
		settle(true);
		if (picked.kind === "agent") closeAgentComposer(picked.id);
		else closeComposer(picked.id);
	};
	const start = () => {
		if (comment.ok !== true || !comment.span.commit || !pickable) return false;
		setHidden(false);
		// One at a time: the one being written goes on, never a second.
		const current = written.findLast(
			(w) => !w.sending && w.span.commit === head,
		);
		if (current?.span.region) {
			raise(draftKey(current.id));
			move(current, current.span.region, true);
			return true;
		}
		settle(pinned());
		pick(
			current?.id ?? openComposer(comment.span, undefined, undefined, false),
		);
		return true;
	};
	const stop = useRef(stopPicking);
	stop.current = stopPicking;
	useEffect(() => {
		if (!picking) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") stop.current();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [picking]);

	// One callback per slot, so a render doesn't take it away and back.
	const takers = useRef(new Map<string, (el: HTMLElement | null) => void>());
	const slot = useCallback((key: string) => {
		const had = takers.current.get(key);
		if (had) return had;
		const take = (el: HTMLElement | null) =>
			setSlots((s) => {
				if (s.get(key) === (el ?? undefined)) return s;
				const next = new Map(s);
				if (el) next.set(key, el);
				else next.delete(key);
				return next;
			});
		takers.current.set(key, take);
		return take;
	}, []);
	const onView = useCallback((next: RegionView | null) => {
		// The image is gone (another view): so is what was to be picked on it.
		if (next === null) setPickingId(null);
		setView((was) =>
			JSON.stringify(was) === JSON.stringify(next) ? was : next,
		);
	}, []);
	const onRevealed = useCallback(() => setReveal(null), []);

	const inBar = (w: Written) =>
		view !== null && w.span.commit === head && !boxed(w);
	return {
		drawn: (key) => drawn.has(key),
		boxed: isDrawn,
		numbered: new Map(regionThreads.map((t) => [t.id, t])),
		slots,
		start,
		show: (key) => openBubble(key, true),
		inBar,
		picking: (id) =>
			picking && picked?.id === id
				? {
						onBoxFocus: () => setPickingId(null),
						onEscape: stopPicking,
						// The other composer may be taller: the image stays in sight.
						onSwitch: (to) => {
							settle(false);
							pick(to);
						},
					}
				: undefined,
		onResolved: (thread, from) => {
			collapse.resolved({ key: thread.id, thread, shown: [thread], from });
		},
		regions: {
			threads: regionThreads,
			drafts,
			asked,
			commits,
			comment: {
				off: commentOff(comment),
				picking,
				onPress: () => (picking ? stopPicking() : void start()),
				button,
			},
			onDrawn: (region) => {
				if (!picked) return;
				settle(true);
				setPickingId(null);
				raise(draftKey(picked.id));
				move(picked, region, true);
			},
			onRemove: (key) => {
				const w = written.find((x) => draftKey(x.id) === key);
				if (!w) return;
				settle(true);
				move(w, undefined, false);
				pick(w.id);
			},
			hidden,
			onHidden: setHidden,
			open,
			onBadge: (key) => openBubble(key, true),
			onClose: closeBubble,
			onRaise: raise,
			slot,
			bar: written.some(inBar),
			reveal,
			onRevealed,
			onView,
		},
	};
}
