import { XIcon } from "@primer/octicons-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { RegionSide } from "../../../../shared/imageRegion";
import { Tooltip } from "../../../Tooltip";
import { useFloatClearCard } from "../../floatClear";
import { boxLabel, type ImageRegions, type ShownBox } from "./regions";

/**
 * Region comments as bubbles over the image (CAR-165): each open thread,
 * agent question and comment being written laid over the picture at its
 * box, out of the flow, so nothing under it moves. The cards themselves
 * are the file list's own, drawn in here (useRegionComments).
 */

/** A rectangle in the layer's pixels. */
export interface AreaBox {
	left: number;
	top: number;
	width: number;
	height: number;
}

/** A bubble's widest, and its distance from the layer's edges. */
export const BUBBLE_W = 400;
const EDGE = 4;
/** Clear of the box's outline; of the ✕ on the corner of one being written. */
const GAP = 8;
const GAP_REMOVE = 24;
/** Tall enough to read and reply in, however little room is left under it. */
const MIN_H = 320;
/** A badge's visible size, and a short thread's height: what a bubble beside its box would cover. */
const BADGE = 24;
const LIKELY_H = 200;
/** A card's header, with its ✕. */
const HEADER_H = 48;

/**
 * Where the bubble of `box` goes in a layer `areaW` × `areaH`, on a screen
 * `viewH` tall: right of the box when it fits there, else left of it, both
 * from the box's top; else under it (as when beside would cover one of
 * `avoid`, the other boxes' badges), over the layer's whole width when it
 * is no wider than a bubble (a phone). A box taller than half the screen
 * has it over its lower part, so both are in sight. It ends with the layer,
 * or past it when that leaves less than MIN_H, and scrolls inside beyond.
 */
export function placeBubble(
	box: AreaBox,
	area: { w: number; h: number },
	viewH: number,
	gap = GAP,
	avoid: readonly AreaBox[] = [],
): { left: number; top: number; width: number; maxHeight: number } {
	const width = Math.min(BUBBLE_W, area.w - 2 * EDGE);
	const covers = (left: number) =>
		avoid.some(
			(o) =>
				o.left < left + width &&
				o.left + BADGE > left &&
				o.top < box.top + LIKELY_H &&
				o.top + BADGE > box.top,
		);
	const sides = [box.left + box.width + gap, box.left - gap - width].filter(
		(l) => l >= EDGE && l + width <= area.w - EDGE,
	);
	const beside = sides.find((l) => !covers(l)) ?? null;
	const left =
		beside ?? Math.max(EDGE, Math.min(box.left, area.w - EDGE - width));
	const top =
		beside !== null ? box.top : box.top + Math.min(box.height + gap, viewH / 2);
	return {
		left,
		top,
		width,
		maxHeight: Math.max(MIN_H, Math.min(area.h - top, viewH * 0.7)),
	};
}

/**
 * Every bubble's place, in the boxes' order: one that would lie over an
 * earlier one's header (its ✕) goes down a header's height, so each can be
 * read and closed however many are open. Open or not they all count, so
 * closing one never moves another.
 */
export function placeBubbles(
	boxes: readonly { key: string; box: AreaBox; removable: boolean }[],
	area: { w: number; h: number },
	viewH: number,
): Map<string, ReturnType<typeof placeBubble>> {
	const out = new Map<string, ReturnType<typeof placeBubble>>();
	for (const b of boxes) {
		const others = boxes.filter((o) => o !== b).map((o) => o.box);
		const gap = b.removable ? GAP_REMOVE : GAP;
		const at = placeBubble(b.box, area, viewH, gap, others);
		const placed = [...out.values()].sort((p, q) => p.top - q.top);
		for (const p of placed) {
			if (
				Math.abs(p.top - at.top) < HEADER_H &&
				p.left < at.left + at.width &&
				at.left < p.left + p.width
			)
				at.top = p.top + HEADER_H;
		}
		out.set(b.key, at);
	}
	return out;
}

/** The ✕'s target on the corner of `box`, wholly inside the layer. */
export function placeRemove(
	box: AreaBox,
	area: { w: number; h: number },
): { left: number; top: number } {
	const inside = (v: number, max: number) =>
		Math.max(0, Math.min(v, Math.max(0, max - 40)));
	return {
		left: inside(box.left + box.width - 20, area.w),
		top: inside(box.top - 20, area.h),
	};
}

/** `box` cut to the part of `frame` it can be seen in (1:1 scrolls the image inside its frame). */
function withinFrame(box: AreaBox, frame: AreaBox): AreaBox {
	const cut = (v: number) =>
		Math.max(frame.left, Math.min(v, frame.left + frame.width));
	const left = cut(box.left);
	return { ...box, left, width: cut(box.left + box.width) - left };
}

interface Measured {
	area: { w: number; h: number };
	viewH: number;
	boxes: Record<string, AreaBox>;
}

/** The boxes of `keys` in the layer's own pixels, kept as the page, the image and its frame's scroll move them. */
function useBoxes(root: React.RefObject<HTMLElement | null>, keys: string) {
	const [at, setAt] = useState<Measured | null>(null);
	const last = useRef("");
	const measure = useCallback(() => {
		const area = root.current?.parentElement;
		if (!area) return;
		const o = area.getBoundingClientRect();
		const rel = (r: DOMRect): AreaBox => ({
			left: r.left - o.left,
			top: r.top - o.top,
			width: r.width,
			height: r.height,
		});
		const boxes: Record<string, AreaBox> = {};
		for (const el of area.querySelectorAll<HTMLElement>("[data-region-key]")) {
			const frame = el.closest('[data-testid="image-stage-frame"]');
			const box = rel(el.getBoundingClientRect());
			boxes[el.dataset.regionKey ?? ""] = frame
				? withinFrame(box, rel(frame.getBoundingClientRect()))
				: box;
		}
		const next: Measured = {
			area: { w: o.width, h: o.height },
			viewH: window.innerHeight,
			boxes,
		};
		const text = JSON.stringify(next);
		if (text === last.current) return;
		last.current = text;
		setAt(next);
	}, [root]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the boxes drawn changed.
	useLayoutEffect(measure, [measure, keys]);
	useEffect(() => {
		const area = root.current?.parentElement;
		if (!area) return;
		// The frame's scroll doesn't bubble: caught on its way down.
		area.addEventListener("scroll", measure, { capture: true, passive: true });
		window.addEventListener("resize", measure);
		const sizes =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(measure);
		sizes?.observe(area);
		for (const el of area.querySelectorAll('[data-testid="image-stage"]'))
			sizes?.observe(el);
		return () => {
			area.removeEventListener("scroll", measure, { capture: true });
			window.removeEventListener("resize", measure);
			sizes?.disconnect();
		};
	}, [root, measure]);
	return at;
}

/**
 * The open bubbles over the image. While a box is being picked they step
 * aside (kept, unseen), so any part of the image can be drawn on. Hidden
 * (the toolbar's eye), only what is being written stays.
 */
export function BubbleLayer(props: {
	regions: ImageRegions;
	boxes: readonly { box: ShownBox; side: RegionSide }[];
}) {
	const { regions } = props;
	const root = useRef<HTMLDivElement>(null);
	const shown = props.boxes.filter(
		({ box }) =>
			box.kind === "draft" ||
			(!regions.hidden && regions.open.includes(box.key)),
	);
	// Hidden, the boxes aren't drawn and measure as none: measured again as
	// they come back, whatever moved meanwhile.
	const at = useBoxes(
		root,
		`${regions.hidden}|${props.boxes
			.map(({ box: b }) => `${b.key}:${JSON.stringify(b.region)}`)
			.join()}`,
	);
	// In the order they first lie over each other: the threads by number,
	// then the agent's and those being written.
	const rank = (b: ShownBox) => b.thread?.n ?? Number.MAX_SAFE_INTEGER;
	const places = at
		? placeBubbles(
				[...props.boxes]
					.sort((a, b) => rank(a.box) - rank(b.box))
					.flatMap(({ box: b }) => {
						const box = at.boxes[b.key];
						return box
							? [{ key: b.key, box, removable: b.removable === true }]
							: [];
					}),
				at.area,
				at.viewH,
			)
		: new Map<string, ReturnType<typeof placeBubble>>();
	return (
		<div
			ref={root}
			data-testid="image-bubbles"
			className={`pointer-events-none absolute inset-0 z-[11] ${
				regions.comment.picking ? "invisible" : ""
			}`}
		>
			{shown.map(({ box, side }) => {
				// Not measured yet (its first frame, never painted): at the top.
				const place =
					places.get(box.key) ??
					placeBubble(
						{ left: 0, top: 0, width: 0, height: 0 },
						at?.area ?? { w: BUBBLE_W, h: 0 },
						at?.viewH ?? 0,
					);
				const z = regions.open.indexOf(box.key);
				return (
					<Bubble
						key={box.key}
						box={box}
						label={boxLabel(box, side)}
						style={{ ...place, zIndex: z < 0 ? undefined : z + 1 }}
						onRaise={() => regions.onRaise(box.key)}
						onClose={
							box.kind === "draft" ? undefined : () => regions.onClose(box.key)
						}
					>
						<Slot take={regions.slot(box.key)} />
					</Bubble>
				);
			})}
			{props.boxes.map(({ box }) => {
				const rect = at?.boxes[box.key];
				if (!box.removable || !rect || !at) return null;
				return (
					<Tooltip key={box.key} content="Remove selection" describe={false}>
						{(trigger) => (
							<button
								type="button"
								{...trigger}
								data-testid="image-region-remove"
								aria-label="Remove selection"
								onClick={() => regions.onRemove(box.key)}
								style={{ ...placeRemove(rect, at.area), zIndex: 999 }}
								className="group pointer-events-auto absolute flex h-10 w-10 items-center justify-center focus-visible:outline-none"
							>
								<span className="flex h-6 w-6 items-center justify-center rounded-full border border-line-strong bg-canvas text-ink shadow-control group-hover:bg-overlay group-focus-visible:outline-2 group-focus-visible:outline-accent">
									<XIcon size={14} aria-hidden />
								</span>
							</button>
						)}
					</Tooltip>
				);
			})}
		</div>
	);
}

/** An element handed to whoever draws in it (a portal). */
export function Slot(props: {
	take: (el: HTMLElement | null) => void;
	className?: string;
}) {
	return <div ref={props.take} className={props.className} />;
}

function Bubble(props: {
	box: ShownBox;
	label: string;
	style: React.CSSProperties;
	onRaise: () => void;
	onClose?: (() => void) | undefined;
	children: ReactNode;
}) {
	// The phone's Files button makes way for its controls, as for any card's.
	const floatCard = useFloatClearCard();
	return (
		// biome-ignore lint/a11y/useSemanticElements: a named group; a fieldset is for form controls.
		<div
			ref={floatCard}
			role="group"
			aria-label={props.label}
			tabIndex={-1}
			data-testid="image-bubble"
			data-bubble-key={props.box.key}
			style={props.style}
			onFocus={props.onRaise}
			onPointerDown={props.onRaise}
			className="pointer-events-auto absolute flex flex-col rounded-lg bg-surface shadow-float focus-visible:outline-2 focus-visible:outline-accent"
		>
			{/* It scrolls inside; the ✕ stays put over the card's header. */}
			<div className="min-h-0 overflow-y-auto overscroll-contain rounded-lg">
				{props.children}
			</div>
			{props.onClose && (
				<Tooltip content="Close" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							data-testid="image-bubble-close"
							aria-label={`Close ${props.label.charAt(0).toLowerCase()}${props.label.slice(1)}`}
							onClick={props.onClose}
							className="absolute top-px right-px flex h-10 w-10 items-center justify-center rounded-md bg-band text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							<XIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			)}
		</div>
	);
}
