/**
 * A region of an image (CAR-165, spec "Later: region comments"): a box the
 * reviewer drew on one side of an image file, in that image's own pixels.
 * On GitHub it is a file comment; carbonless's hidden marker carries the
 * box as `region=<old|new>@<commit>:<x>,<y>,<w>,<h>` (server marker.ts),
 * so crb can draw it again. The marker comes from a GitHub comment body:
 * untrusted, so it is parsed strictly here and clamped to the image where
 * drawn; one that doesn't parse leaves a plain file comment.
 */

/** Which side of the diff the box was drawn on: the old image or the new. */
export type RegionSide = "old" | "new";

export interface ImageRegion {
	side: RegionSide;
	/** The commit whose image the box was drawn on (a full hex OID). */
	commit: string;
	/** The box in the image's own pixels: top-left corner and size (integers, w and h > 0). */
	x: number;
	y: number;
	w: number;
	h: number;
}

/** No image crb shows is this large: a number past it isn't a pixel. */
export const MAX_REGION_PX = 1_000_000;

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The marker's value: side, full OID, four integers of at most 7 digits. */
const TEXT =
	/^(old|new)@([0-9a-f]{40}|[0-9a-f]{64}):(\d{1,7}),(\d{1,7}),(\d{1,7}),(\d{1,7})$/;

const px = (v: unknown, min: number): v is number =>
	typeof v === "number" &&
	Number.isInteger(v) &&
	v >= min &&
	v <= MAX_REGION_PX;

/** `v` as a region when it is exactly one (a request's, a stored draft's); else null. */
export function asRegion(v: unknown): ImageRegion | null {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
	const r = v as Record<string, unknown>;
	if (r.side !== "old" && r.side !== "new") return null;
	if (typeof r.commit !== "string" || !COMMIT.test(r.commit)) return null;
	if (!px(r.x, 0) || !px(r.y, 0) || !px(r.w, 1) || !px(r.h, 1)) return null;
	return { side: r.side, commit: r.commit, x: r.x, y: r.y, w: r.w, h: r.h };
}

/** The marker's value for `r`: `new@<commit>:<x>,<y>,<w>,<h>`. */
export function regionText(r: ImageRegion): string {
	return `${r.side}@${r.commit}:${r.x},${r.y},${r.w},${r.h}`;
}

/** A marker's `region=` value, parsed; null for anything that isn't exactly one. */
export function parseRegion(text: string): ImageRegion | null {
	const m = TEXT.exec(text);
	if (!m) return null;
	const [, side, commit, x, y, w, h] = m;
	return asRegion({
		side,
		commit,
		x: Number(x),
		y: Number(y),
		w: Number(w),
		h: Number(h),
	});
}

/** Two regions are the same box on the same image. */
export function sameRegion(
	a: ImageRegion | null | undefined,
	b: ImageRegion | null | undefined,
): boolean {
	if (!a || !b) return !a && !b;
	return regionText(a) === regionText(b);
}

/**
 * `r` clipped to an image of `size` (its own pixels); null when nothing of
 * it is on the image (a box from a larger version, a forged one), so it
 * isn't drawn and its thread stays a file comment.
 */
export function clampRegion(
	r: ImageRegion,
	size: { w: number; h: number },
): ImageRegion | null {
	if (!(size.w > 0 && size.h > 0)) return null;
	const x = Math.min(Math.max(r.x, 0), size.w);
	const y = Math.min(Math.max(r.y, 0), size.h);
	const right = Math.min(r.x + r.w, size.w);
	const bottom = Math.min(r.y + r.h, size.h);
	if (right <= x || bottom <= y) return null;
	return { ...r, x, y, w: right - x, h: bottom - y };
}

/** `old` 1a2b3c4: (10, 20) 30×40 px, as the agent and a tooltip read it. */
export function regionWords(r: ImageRegion): string {
	return `the ${r.side} image at ${r.commit.slice(0, 7)}, box at (${r.x}, ${r.y}), ${r.w}×${r.h} px`;
}
