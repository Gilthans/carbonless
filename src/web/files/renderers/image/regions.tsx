import { SparkleFillIcon } from "@primer/octicons-react";
import {
	type CSSProperties,
	type RefObject,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	clampRegion,
	type ImageRegion,
	type RegionSide,
} from "../../../../shared/imageRegion";
import { Tooltip } from "../../../Tooltip";
import type { Size, StageGeometry } from "./stage";

/**
 * Region comments on an image (CAR-165, spec "Region comments"): a
 * box drawn on one side of the image, posted as a GitHub file comment whose
 * marker carries it. Here: the boxes drawn on the stage (each thread's,
 * numbered, and the one being written) and the layer that draws a new one;
 * their comments lie over the image as bubbles (bubbles.tsx), wired in
 * useRegionComments.tsx. None of it touches a review state: the image
 * stays one whole-file unit.
 */

/**
 * The images on screen, as ImageParts reports them: the sides it shows
 * and, once loaded, the size of each that has one (its own pixels; an SVG
 * may have none). Null anywhere: no image is drawn (a fallback, waiting
 * for a tap, another view). What decides where a comment shows: a box
 * drawn on these has a bubble, any other thread is in the file's list
 * (drawnOn), so none is ever in neither.
 */
export interface RegionView {
	/** Every side shown has loaded. */
	ready: boolean;
	shown: readonly RegionSide[];
	sizes: Partial<Record<RegionSide, Size>>;
}

/** What the image view needs of a file's region comments. */
export interface ImageRegions {
	/** The file's threads with a region, numbered. */
	threads: readonly RegionThread[];
	/** The comments and agent questions being written on a box. */
	drafts: readonly RegionDraft[];
	/** Open agent conversations asked on a box (not yet a GitHub thread's). */
	asked?: readonly { id: string; region: ImageRegion }[];
	/** The commit each side shows: a box from another is drawn as possibly outdated. */
	commits: { old?: string | undefined; new?: string | undefined };
	/** The toolbar's Comment. */
	comment: {
		/** Why it can't start; undefined: it can. */
		off?: string | undefined;
		/** A box is being picked: a drag on the image draws it. */
		picking: boolean;
		onPress: () => void;
		button: RefObject<HTMLButtonElement | null>;
	};
	onDrawn: (region: ImageRegion) => void;
	/** Remove selection, on a draft's box. */
	onRemove: (id: string) => void;
	/** The boxes, badges and bubbles are hidden (not what is being written). */
	hidden: boolean;
	onHidden: (hidden: boolean) => void;
	/** The bubbles open, by box key, the last raised last. */
	open: readonly string[];
	/** A box's badge: its bubble opens, or comes to the top. */
	onBadge: (key: string) => void;
	onClose: (key: string) => void;
	onRaise: (key: string) => void;
	/** Takes the element a bubble's (or, "bar", the toolbar's) comment is drawn in. */
	slot: (key: string) => (el: HTMLElement | null) => void;
	/** A comment being written with no box shows under the toolbar. */
	bar: boolean;
	/** A box to bring in sight from under the slider or the fade, once. */
	reveal: string | null;
	onRevealed: () => void;
	onView: (view: RegionView | null) => void;
}

interface RegionDraft {
	id: string;
	region: ImageRegion;
	/** On its way: its box can't be removed. */
	sending: boolean;
}

export interface RegionThread {
	id: string;
	/** Its badge's number. */
	n: number;
	region: ImageRegion;
	resolved: boolean;
	/** The image its box is on in this view (placeRegion): what its labels name. */
	shownOn: RegionSide;
}

/** One box as drawn on a side's image: clamped to it. */
export interface ShownBox {
	/** The thread's id, `agent-<id>` or `draft-<id>`: its bubble's too. */
	key: string;
	region: ImageRegion;
	/** A thread's (numbered), one being written, or an open agent question's. */
	kind: "thread" | "draft" | "agent";
	thread?: RegionThread | undefined;
	outdated: boolean;
	/** Its draft can still lose it (Remove selection). */
	removable?: boolean;
}

export const agentKey = (id: string) => `agent-${id}`;
export const draftKey = (id: string) => `draft-${id}`;

/**
 * Where a box shows among the `shown` sides, whose commits are `commits`:
 * on the side showing the very commit it was drawn on, solid (in the since
 * view a box drawn on the after image at PS1 is on the before image, PS1's);
 * else on the side it was drawn on, flagged as possibly outdated when that
 * side shows another commit; null when that side isn't shown either.
 */
export function placeRegion(
	region: Pick<ImageRegion, "side" | "commit">,
	commits: ImageRegions["commits"],
	shown: readonly RegionSide[],
): { side: RegionSide; outdated: boolean } | null {
	const exact = shown.filter((s) => commits[s] === region.commit);
	if (exact.includes(region.side))
		return { side: region.side, outdated: false };
	const other = exact[0];
	if (other) return { side: other, outdated: false };
	if (!shown.includes(region.side)) return null;
	const commit = commits[region.side];
	return {
		side: region.side,
		outdated: commit !== undefined && commit !== region.commit,
	};
}

/**
 * The box of `region` as `view` draws it: the side (placeRegion) and the
 * box clipped to its image. Null when it isn't drawn (no image, not
 * loaded, its side not shown, a side with no size, off the image): its
 * comment is then in the file's list. The one place that decides it.
 */
export function drawnOn(
	region: ImageRegion,
	commits: ImageRegions["commits"],
	view: RegionView | null,
): { side: RegionSide; outdated: boolean; region: ImageRegion } | null {
	if (!view?.ready) return null;
	const at = placeRegion(region, commits, view.shown);
	const size = at && view.sizes[at.side];
	const r = size && clampRegion(region, size);
	return at && r ? { ...at, region: r } : null;
}

/** The boxes `view` draws on `side`: the threads', the drafts', then the open agent questions'. */
export function boxesOn(
	regions: Pick<ImageRegions, "threads" | "drafts" | "asked" | "commits">,
	side: RegionSide,
	view: RegionView | null,
): ShownBox[] {
	const out: ShownBox[] = [];
	const add = (
		key: string,
		region: ImageRegion,
		more: Pick<ShownBox, "thread" | "kind" | "removable">,
	) => {
		const at = drawnOn(region, regions.commits, view);
		if (at?.side !== side) return;
		out.push({ key, region: at.region, outdated: at.outdated, ...more });
	};
	for (const t of regions.threads)
		add(t.id, t.region, { thread: t, kind: "thread" });
	for (const d of regions.drafts)
		add(draftKey(d.id), d.region, { kind: "draft", removable: !d.sending });
	for (const a of regions.asked ?? [])
		add(agentKey(a.id), a.region, { kind: "agent" });
	return out;
}

/** A box's place on the stage, in percent of it (the stage is in image pixels, pinned top-left). */
export function boxStyle(
	r: Pick<ImageRegion, "x" | "y" | "w" | "h">,
	stage: Pick<StageGeometry, "w" | "h">,
): CSSProperties {
	return {
		left: `${(r.x / stage.w) * 100}%`,
		top: `${(r.y / stage.h) * 100}%`,
		width: `${(r.w / stage.w) * 100}%`,
		height: `${(r.h / stage.h) * 100}%`,
	};
}

/**
 * A box drawn on the stage at `stage`'s fractions `a` and `b` (0..1 each
 * way, any two corners), on an image of `size`, in that image's own
 * pixels: rounded to whole pixels, clamped to the image; null when it is not a box
 * there (a tap, or wholly off the image).
 */
export function drawnRegion(
	a: { x: number; y: number },
	b: { x: number; y: number },
	stage: Pick<StageGeometry, "w" | "h">,
	size: Size,
	side: RegionSide,
	commit: string,
): ImageRegion | null {
	const x0 = Math.round(Math.min(a.x, b.x) * stage.w);
	const y0 = Math.round(Math.min(a.y, b.y) * stage.h);
	const x1 = Math.round(Math.max(a.x, b.x) * stage.w);
	const y1 = Math.round(Math.max(a.y, b.y) * stage.h);
	return clampRegion(
		{
			side,
			commit,
			x: x0,
			y: y0,
			w: Math.max(1, x1 - x0),
			h: Math.max(1, y1 - y0),
		},
		size,
	);
}

// The thread the reviewer is pointing at in the file's list: its box lights.
let lit: string | null = null;
const listeners = new Set<() => void>();
export const regionHighlight = {
	set(id: string | null) {
		if (lit === id) return;
		lit = id;
		for (const l of listeners) l();
	},
	/** Clears `id`'s highlight only (a later pointer elsewhere stays). */
	clear(id: string) {
		if (lit === id) regionHighlight.set(null);
	},
	get: () => lit,
	subscribe(l: () => void) {
		listeners.add(l);
		return () => {
			listeners.delete(l);
		};
	},
};
const useHighlight = () =>
	useSyncExternalStore(
		regionHighlight.subscribe,
		regionHighlight.get,
		() => null,
	);

const sideName = (side: RegionSide) => (side === "old" ? "before" : "after");

/** The part of the stage (percent across) a side's image shows in: the slider's; all or none of it for the fade. */
export interface SideShown {
	from: number;
	to: number;
}

/** Whether a box is wholly under the other side's image (the slider's, the fade's). */
export function boxCovered(
	r: Pick<ImageRegion, "x" | "w">,
	stage: Pick<StageGeometry, "w">,
	shown: SideShown,
): boolean {
	const left = (r.x / stage.w) * 100;
	const right = ((r.x + r.w) / stage.w) * 100;
	return right <= shown.from || left >= shown.to;
}

/**
 * The boxes over one side's image on the stage. A box's outline shows only
 * where its image does (`shown`: the slider, the fade); its badge always
 * does, faded while its box is wholly covered, so no comment goes out of
 * reach with the slider. Boxes don't take the pointer; a badge, inside its
 * box's top-left corner (40px to tap), opens its bubble.
 */
export function RegionLayer(props: {
	boxes: readonly ShownBox[];
	geometry: StageGeometry;
	side: RegionSide;
	regions: ImageRegions;
	shown?: SideShown;
}) {
	const highlight = useHighlight();
	const { regions, geometry } = props;
	const shown = props.shown ?? { from: 0, to: 100 };
	const boxes = regions.hidden
		? props.boxes.filter((b) => b.kind === "draft")
		: props.boxes;
	if (boxes.length === 0) return null;
	return (
		<div
			data-testid="image-regions"
			data-side={props.side}
			className="pointer-events-none absolute inset-0"
		>
			<div
				aria-hidden
				className="absolute inset-0"
				style={{ clipPath: `inset(0 ${100 - shown.to}% 0 ${shown.from}%)` }}
			>
				{boxes.map((b) => {
					const on = b.key === highlight;
					const tone =
						b.kind === "agent"
							? "outline-agent-ink"
							: b.kind === "draft"
								? "outline-accent"
								: b.thread?.resolved
									? "outline-ok"
									: "outline-warn";
					return (
						<div
							key={b.key}
							className={`absolute rounded-sm outline-offset-0 ${tone} ${
								b.outdated ? "outline-dashed" : "outline-solid"
							} ${on ? "bg-accent/15 outline-[3px]" : "outline-2"} shadow-[0_0_0_1px_var(--color-canvas)]`}
							style={boxStyle(b.region, geometry)}
						/>
					);
				})}
			</div>
			{boxes.map((b) => (
				<div
					key={b.key}
					data-testid={
						b.kind === "thread"
							? "image-region"
							: b.kind === "agent"
								? "image-region-agent"
								: "image-region-draft"
					}
					data-region-key={b.key}
					data-thread={b.thread?.id}
					data-outdated={b.outdated || undefined}
					data-lit={b.key === highlight || undefined}
					data-covered={boxCovered(b.region, geometry, shown) || undefined}
					className="absolute"
					style={boxStyle(b.region, geometry)}
				>
					{b.kind !== "draft" && (
						<RegionBadge
							box={b}
							side={props.side}
							covered={boxCovered(b.region, geometry, shown)}
							picking={regions.comment.picking}
							open={regions.open.includes(b.key)}
							onPress={() => regions.onBadge(b.key)}
						/>
					)}
				</div>
			))}
		</div>
	);
}

/** A box's bubble, named: "Region 2 on the before image". */
export function boxLabel(b: ShownBox, side: RegionSide): string {
	if (b.thread) return regionLabel({ n: b.thread.n, shownOn: side });
	return b.kind === "agent"
		? `Agent question on the ${sideName(side)} image`
		: `Comment on the ${sideName(side)} image`;
}

function RegionBadge(props: {
	box: ShownBox;
	side: RegionSide;
	covered: boolean;
	/** A box is being drawn: the press goes to the image, so one can start on a badge. */
	picking: boolean;
	open: boolean;
	onPress: () => void;
}) {
	const { box } = props;
	const flag = box.outdated ? "may be outdated" : "";
	const tone =
		box.kind === "agent"
			? "border-agent-ink text-agent-ink"
			: box.thread?.resolved
				? "border-ok text-ink"
				: "border-warn text-ink";
	return (
		<Tooltip
			content={[boxLabel(box, props.side), flag].filter(Boolean).join(" · ")}
			describe={false}
		>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					data-testid="image-region-badge"
					aria-label={[
						box.thread
							? `Region comment ${box.thread.n}`
							: boxLabel(box, props.side),
						flag,
					]
						.filter(Boolean)
						.join(", ")}
					aria-expanded={props.open}
					onClick={props.onPress}
					onMouseEnter={() => {
						trigger.onMouseEnter();
						regionHighlight.set(box.key);
					}}
					onMouseLeave={() => {
						trigger.onMouseLeave();
						regionHighlight.clear(box.key);
					}}
					className={`${props.picking ? "pointer-events-none" : "pointer-events-auto"} absolute top-0 left-0 flex h-10 w-10 items-start justify-start rounded-md p-0.5 focus-visible:outline-2 focus-visible:outline-accent`}
				>
					<span
						aria-hidden
						className={`flex h-5 min-w-5 items-center justify-center rounded-full border-2 bg-canvas px-1 font-semibold text-xs tabular-nums leading-none ${tone} ${
							box.outdated ? "border-dashed" : ""
						} ${props.covered ? "opacity-60" : ""}`}
					>
						{box.thread ? box.thread.n : <SparkleFillIcon size={10} />}
					</span>
				</button>
			)}
		</Tooltip>
	);
}

/**
 * Draw mode's layer over the stage: a drag draws a box (shown as it
 * goes), on the side `sideAt` says the press is on; on release `onDrawn`
 * gets it in that image's pixels. It takes every touch on the stage
 * (touch-action none) while it is there, so a drag draws rather than
 * pans; the page pans again once draw mode is off.
 */
export function DrawLayer(props: {
	geometry: StageGeometry;
	/** The side under a press at stage fraction `x`, with its image's size; null: none there. */
	sideAt: (
		x: number,
	) => { side: RegionSide; size: Size; commit: string } | null;
	onDrawn: (region: ImageRegion) => void;
}) {
	const box = useRef<HTMLDivElement>(null);
	const [drag, setDrag] = useState<{
		id: number;
		from: { x: number; y: number };
		to: { x: number; y: number };
		on: { side: RegionSide; size: Size; commit: string };
	} | null>(null);
	const at = (e: { clientX: number; clientY: number }) => {
		const r = box.current?.getBoundingClientRect();
		if (!r || r.width === 0 || r.height === 0) return null;
		const clamp = (v: number) => Math.min(1, Math.max(0, v));
		return {
			x: clamp((e.clientX - r.left) / r.width),
			y: clamp((e.clientY - r.top) / r.height),
		};
	};
	const shown =
		drag &&
		drawnRegion(
			drag.from,
			drag.to,
			props.geometry,
			drag.on.size,
			drag.on.side,
			drag.on.commit,
		);
	return (
		<div
			ref={box}
			data-testid="image-draw-layer"
			aria-hidden
			className="absolute inset-0 cursor-crosshair touch-none select-none"
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				const p = at(e);
				const on = p && props.sideAt(p.x);
				if (!p || !on) return;
				e.preventDefault();
				e.currentTarget.setPointerCapture?.(e.pointerId);
				setDrag({ id: e.pointerId, from: p, to: p, on });
			}}
			onPointerMove={(e) => {
				if (!drag || drag.id !== e.pointerId) return;
				const p = at(e);
				if (p) setDrag({ ...drag, to: p });
			}}
			onPointerUp={(e) => {
				if (!drag || drag.id !== e.pointerId) return;
				const p = at(e) ?? drag.to;
				setDrag(null);
				const r = box.current?.getBoundingClientRect();
				// A tap (under 4 CSS px both ways) is no box; a thin drag is
				// one, at least a pixel of the image each way (drawnRegion).
				const moved =
					r &&
					(Math.abs(p.x - drag.from.x) * r.width >= 4 ||
						Math.abs(p.y - drag.from.y) * r.height >= 4);
				if (!moved) return;
				const region = drawnRegion(
					drag.from,
					p,
					props.geometry,
					drag.on.size,
					drag.on.side,
					drag.on.commit,
				);
				if (region) props.onDrawn(region);
			}}
			onPointerCancel={() => setDrag(null)}
		>
			{shown && (
				<div
					data-testid="image-region-drawing"
					className="absolute rounded-sm bg-accent/10 outline-2 outline-accent outline-dashed"
					style={boxStyle(shown, props.geometry)}
				/>
			)}
		</div>
	);
}

/** Box-select, 16px, in the octicons' style (they have none): a comment on a region, in a list. */
export function RegionIcon({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden
			viewBox="0 0 16 16"
			width={16}
			height={16}
			fill="currentColor"
			className={`shrink-0 ${className ?? ""}`}
		>
			<path d="M1 1.75C1 1.34 1.34 1 1.75 1h2.5a.75.75 0 0 1 0 1.5H2.5v1.75a.75.75 0 0 1-1.5 0Zm5.5 0A.75.75 0 0 1 7.25 1h1.5a.75.75 0 0 1 0 1.5h-1.5a.75.75 0 0 1-.75-.75ZM11 1.75a.75.75 0 0 1 .75-.75h2.5c.41 0 .75.34.75.75v2.5a.75.75 0 0 1-1.5 0V2.5h-1.75a.75.75 0 0 1-.75-.75ZM1.75 6.5a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5a.75.75 0 0 1 .75-.75Zm12.5 0a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5a.75.75 0 0 1 .75-.75ZM1.75 11a.75.75 0 0 1 .75.75v1.75h1.75a.75.75 0 0 1 0 1.5h-2.5a.75.75 0 0 1-.75-.75v-2.5a.75.75 0 0 1 .75-.75Zm4.75 3.25a.75.75 0 0 1 .75-.75h1.5a.75.75 0 0 1 0 1.5h-1.5a.75.75 0 0 1-.75-.75Zm7.75-3.25a.75.75 0 0 1 .75.75v2.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-1.75a.75.75 0 0 1 .75-.75Z" />
		</svg>
	);
}

/**
 * A file's threads with a region, numbered 1, 2, … by when they were made
 * (the id breaks a tie): the same number on the image's badge and the
 * thread list's chip. `shownOn` goes by the images `in_` shows.
 */
export function numberRegions(
	threads: readonly {
		id: string;
		subject: "line" | "file";
		region?: ImageRegion | undefined;
		createdAt: string;
		resolved: boolean;
	}[],
	in_?: { commits: ImageRegions["commits"]; shown: readonly RegionSide[] },
): RegionThread[] {
	return threads
		.filter((t) => t.subject === "file" && t.region !== undefined)
		.sort(
			(a, b) =>
				a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
		)
		.map((t, i) => {
			const region = t.region as ImageRegion;
			const at = in_ && placeRegion(region, in_.commits, in_.shown);
			return {
				id: t.id,
				n: i + 1,
				region,
				resolved: t.resolved,
				shownOn: at?.side ?? region.side,
			};
		});
}

/** "Region 2 on the before image": the image its box is on (placeRegion), as its badge and list chip both say. */
export function regionLabel(t: Pick<RegionThread, "n" | "shownOn">): string {
	return `Region ${t.n} on the ${sideName(t.shownOn)} image`;
}

/**
 * Why Comment is off, from the file comment's state (FileDiff's
 * useFileComment); undefined when it isn't. While that is still being read,
 * that it is; when the read failed, that it did (never a reason that isn't
 * one, nor loading for an error).
 */
export function commentOff(comment: {
	ok: true | string;
	loaded: boolean;
	failed?: boolean;
}): string | undefined {
	if (comment.ok === true) return undefined;
	if (comment.loaded) return comment.ok;
	return comment.failed ? "The PR didn't load: refresh to comment" : "Loading…";
}
