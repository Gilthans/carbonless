/**
 * Draws the toolbar icon (CAR-413) at 32 px: the base bitmap, the small dot
 * at the top right (the update ↑, or the menu check's …/✓/!), the marigold
 * frame while a pop plays. The 16 px icon is that drawing scaled down,
 * never drawn small. `drawIcon` takes a context so tests can record it.
 */
import { BADGE_COLOR, BADGE_TEXT_COLOR, NOTES, type Note } from "./badge";
import { loadBases } from "./icons";
import { BLOOM_CENTER, type BloomFrame } from "./marigold";

export type Dot = { color: string; glyph: "↑" | "…" | "✓" | "!" } | null;

/** The slice of CanvasRenderingContext2D drawing needs. */
export type Ctx2D = Pick<
	CanvasRenderingContext2D,
	| "save"
	| "restore"
	| "translate"
	| "rotate"
	| "beginPath"
	| "arc"
	| "ellipse"
	| "fill"
	| "stroke"
	| "moveTo"
	| "lineTo"
	| "drawImage"
	| "clearRect"
	| "fillStyle"
	| "strokeStyle"
	| "lineWidth"
	| "globalAlpha"
	| "imageSmoothingQuality"
>;

const S = 32;
const DOT = { x: 25.6, y: 6.4, outer: 6.4, inner: 5 } as const;

/** The dot to draw: the update ↑ wins; else the menu check's note; else none. */
export function dotFor(waiting: string | null, note: Note | null): Dot {
	if (waiting) return { color: BADGE_COLOR, glyph: "↑" };
	if (!note) return null;
	const { text, color } = NOTES[note];
	return { color, glyph: text as "…" | "✓" | "!" };
}

function drawDot(ctx: Ctx2D, dot: NonNullable<Dot>): void {
	const { x, y, outer, inner } = DOT;
	ctx.fillStyle = BADGE_TEXT_COLOR;
	ctx.beginPath();
	ctx.arc(x, y, outer, 0, Math.PI * 2);
	ctx.fill();
	ctx.fillStyle = dot.color;
	ctx.beginPath();
	ctx.arc(x, y, inner, 0, Math.PI * 2);
	ctx.fill();
	ctx.strokeStyle = BADGE_TEXT_COLOR;
	ctx.fillStyle = BADGE_TEXT_COLOR;
	ctx.lineWidth = 1.8;
	const path = (...pts: [number, number][]) => {
		ctx.beginPath();
		pts.forEach(([px, py], i) => {
			if (i) ctx.lineTo(x + px, y + py);
			else ctx.moveTo(x + px, y + py);
		});
		ctx.stroke();
	};
	const dotAt = (px: number, py: number) => {
		ctx.beginPath();
		ctx.arc(x + px, y + py, 0.9, 0, Math.PI * 2);
		ctx.fill();
	};
	if (dot.glyph === "↑") {
		path([0, 2.8], [0, -2.6]);
		path([-2.2, -0.4], [0, -2.6], [2.2, -0.4]);
	} else if (dot.glyph === "✓") {
		path([-2.4, 0.2], [-0.8, 1.9], [2.5, -1.9]);
	} else if (dot.glyph === "!") {
		path([0, -2.8], [0, 0.6]);
		dotAt(0, 2.6);
	} else {
		for (const px of [-2.8, 0, 2.8]) dotAt(px, 0.8);
	}
}

function drawBloom(ctx: Ctx2D, b: BloomFrame): void {
	const { x, y } = BLOOM_CENTER;
	ctx.save();
	ctx.globalAlpha = b.opacity;
	ctx.translate(x, y);
	ctx.rotate(b.turn);
	for (const p of b.petals) {
		ctx.save();
		ctx.rotate((p.rotate * Math.PI) / 180);
		ctx.beginPath();
		ctx.ellipse(p.cx, p.cy, p.rx, p.ry, 0, 0, Math.PI * 2);
		ctx.fillStyle = p.fill;
		ctx.fill();
		ctx.restore();
	}
	ctx.beginPath();
	ctx.arc(0, 0, b.heart.r, 0, Math.PI * 2);
	ctx.fillStyle = b.heart.fill;
	ctx.fill();
	ctx.restore();
	ctx.save();
	for (const f of b.flying) {
		ctx.globalAlpha = f.opacity;
		ctx.beginPath();
		ctx.ellipse(
			x + f.dx,
			y + f.dy,
			f.rx,
			f.ry,
			(f.rotate * Math.PI) / 180,
			0,
			Math.PI * 2,
		);
		ctx.fillStyle = f.fill;
		ctx.fill();
	}
	ctx.restore();
}

/** The icon on a 32×32 context: base, the bloom, then the dot on top. */
export function drawIcon(
	ctx: Ctx2D,
	base: CanvasImageSource,
	dot: Dot,
	bloom: BloomFrame | null,
): void {
	ctx.clearRect(0, 0, S, S);
	ctx.drawImage(base, 0, 0, S, S);
	if (bloom) drawBloom(ctx, bloom);
	if (dot) drawDot(ctx, dot);
}

function context(size: number): {
	canvas: OffscreenCanvas;
	ctx: OffscreenCanvasRenderingContext2D;
} {
	const canvas = new OffscreenCanvas(size, size);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	return { canvas, ctx };
}

/** SetIcon's `imageData`: the 32 px drawing, and that drawing scaled to 16. */
export async function iconImageData(
	state: "default" | "lit",
	dot: Dot,
	bloom: BloomFrame | null,
): Promise<Record<"16" | "32", ImageData>> {
	const bases = await loadBases();
	const big = context(S);
	drawIcon(big.ctx, bases[state], dot, bloom);
	const small = context(16);
	small.ctx.imageSmoothingQuality = "high";
	small.ctx.drawImage(big.canvas, 0, 0, 16, 16);
	return {
		"32": big.ctx.getImageData(0, 0, S, S),
		"16": small.ctx.getImageData(0, 0, 16, 16),
	};
}

/** The plain lit icon (no dot, no bloom) as SetIcon's `imageData`. */
export const litImageData = (): Promise<Record<string, ImageData>> =>
	iconImageData("lit", null, null);
