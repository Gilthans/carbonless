import {
	type CSSProperties,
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
import { threadFocus } from "../../threadFocus";
import type { Size, StageGeometry } from "./stage";

/**
 * Region comments on an image (CAR-165, spec "Region comments"): a
 * box drawn on one side of the image, posted as a GitHub file comment whose
 * marker carries it. Here: the boxes drawn on the stage (each thread's,
 * numbered, and the one being written) and the layer that draws a new one.
 * None of it touches a review state: the image stays one whole-file unit.
 */

/** A file's region threads and what the image view needs to draw and start them. */
export interface ImageRegions {
	/** The file's threads with a region, numbered as the file's thread list numbers them. */
	threads: readonly RegionThread[];
	/** Boxes of comments (and agent questions) being written. */
	drafts: readonly ImageRegion[];
	/** Open agent conversations asked on a box (not yet a GitHub thread's). */
	asked?: readonly { id: string; region: ImageRegion }[];
	/** The commit each side shows: a box from another is drawn as possibly outdated. */
	commits: { old?: string | undefined; new?: string | undefined };
	/** Starts a comment on a drawn box; a string says why drawing is off. */
	draw: ((region: ImageRegion) => void) | string;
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
interface ShownBox {
	key: string;
	region: ImageRegion;
	/** A thread's (numbered), one being written, or an open agent question's. */
	kind: "thread" | "draft" | "agent";
	thread?: RegionThread | undefined;
	outdated: boolean;
}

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
 * The boxes on `side`'s image of `size` (its own pixels), among the
 * `shown` sides: each thread's and draft's that places there
 * (placeRegion) and lies on the image (clamped), then the open agent
 * questions'. A box off the image is not drawn (its thread still lists as
 * a file comment).
 */
export function boxesOn(
	regions: ImageRegions | undefined,
	side: RegionSide,
	size: Size | undefined,
	shown: readonly RegionSide[],
): ShownBox[] {
	if (!regions || !size || !(size.w > 0 && size.h > 0)) return [];
	const out: ShownBox[] = [];
	const add = (
		key: string,
		region: ImageRegion,
		more: Pick<ShownBox, "thread" | "kind">,
	) => {
		const at = placeRegion(region, regions.commits, shown);
		if (at?.side !== side) return;
		const r = clampRegion(region, size);
		if (r) out.push({ key, region: r, outdated: at.outdated, ...more });
	};
	for (const t of regions.threads)
		add(t.id, t.region, { thread: t, kind: "thread" });
	regions.drafts.forEach((d, i) => {
		add(`draft-${i}`, d, { kind: "draft" });
	});
	for (const a of regions.asked ?? [])
		add(`agent-${a.id}`, a.region, { kind: "agent" });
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

/**
 * The boxes over one side's image on the stage (`style`: a slider's clip,
 * so each side shows only where its image does). Boxes don't take the
 * pointer; a thread's badge, inside its top-left corner (40px to tap),
 * brings up its thread.
 */
export function RegionLayer(props: {
	boxes: readonly ShownBox[];
	geometry: StageGeometry;
	side: RegionSide;
	style?: CSSProperties;
	/** Draw mode: the badges let a press through, so a box can start on one. */
	drawing?: boolean | undefined;
}) {
	const highlight = useHighlight();
	if (props.boxes.length === 0) return null;
	return (
		<div
			data-testid="image-regions"
			data-side={props.side}
			className="pointer-events-none absolute inset-0"
			style={props.style}
		>
			{props.boxes.map((b) => {
				const t = b.thread;
				const on = t !== undefined && t.id === highlight;
				const tone =
					b.kind === "agent"
						? "outline-agent-ink"
						: !t
							? "outline-accent"
							: t.resolved
								? "outline-ok"
								: "outline-warn";
				return (
					<div
						key={b.key}
						data-testid={
							b.kind === "thread"
								? "image-region"
								: b.kind === "agent"
									? "image-region-agent"
									: "image-region-draft"
						}
						data-thread={t?.id}
						data-outdated={b.outdated || undefined}
						data-lit={on || undefined}
						className={`absolute rounded-sm outline-offset-0 ${tone} ${
							b.outdated ? "outline-dashed" : "outline-solid"
						} ${on ? "bg-accent/15 outline-[3px]" : "outline-2"} shadow-[0_0_0_1px_var(--color-canvas)]`}
						style={boxStyle(b.region, props.geometry)}
					>
						{t && (
							<RegionBadge
								thread={t}
								outdated={b.outdated}
								side={props.side}
								drawing={props.drawing === true}
							/>
						)}
					</div>
				);
			})}
		</div>
	);
}

function RegionBadge(props: {
	thread: RegionThread;
	outdated: boolean;
	side: RegionSide;
	drawing: boolean;
}) {
	const { thread } = props;
	const tip = `${regionLabel({ n: thread.n, shownOn: props.side })}${
		props.outdated ? " · may be outdated" : ""
	}`;
	return (
		<Tooltip content={tip} describe={false}>
			{(trigger) => (
				<button
					type="button"
					{...trigger}
					data-testid="image-region-badge"
					aria-label={`Region comment ${thread.n}${props.outdated ? ", may be outdated" : ""}`}
					onClick={() => threadFocus.request({ id: thread.id })}
					onMouseEnter={() => {
						trigger.onMouseEnter();
						regionHighlight.set(thread.id);
					}}
					onMouseLeave={() => {
						trigger.onMouseLeave();
						regionHighlight.clear(thread.id);
					}}
					className={`${props.drawing ? "pointer-events-none" : "pointer-events-auto"} absolute top-0 left-0 flex h-10 w-10 items-start justify-start rounded-md p-0.5 focus-visible:outline-2 focus-visible:outline-accent`}
				>
					<span
						aria-hidden
						className={`flex h-5 min-w-5 items-center justify-center rounded-full border-2 bg-canvas px-1 font-semibold text-ink text-xs tabular-nums leading-none ${
							thread.resolved ? "border-ok" : "border-warn"
						} ${props.outdated ? "border-dashed" : ""}`}
					>
						{thread.n}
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

/** Box-select, 16px, in the octicons' style (they have none): Comment on a region. */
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
 * thread list's chip.
 */
export function numberRegions(
	threads: readonly {
		id: string;
		subject: "line" | "file";
		region?: ImageRegion | undefined;
		createdAt: string;
		resolved: boolean;
	}[],
	view?: { commits: ImageRegions["commits"]; shown: readonly RegionSide[] },
): RegionThread[] {
	return threads
		.filter((t) => t.subject === "file" && t.region !== undefined)
		.sort(
			(a, b) =>
				a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
		)
		.map((t, i) => {
			const region = t.region as ImageRegion;
			const at = view && placeRegion(region, view.commits, view.shown);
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
 * Draw mode's start for the file comment's state (FileDiff useFileComment):
 * `start` when a comment can be made; else why not; while that is still
 * being read, that it is; and when the read failed, that it did (never a
 * reason that isn't one, nor loading for an error).
 */
export function regionDraw(
	comment: { ok: true | string; loaded: boolean; failed?: boolean },
	start: (region: ImageRegion) => void,
): ImageRegions["draw"] {
	if (comment.ok === true) return start;
	if (comment.loaded) return comment.ok;
	return comment.failed ? "The PR didn't load: refresh to comment" : "Loading…";
}
