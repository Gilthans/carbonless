/**
 * A Pollock-style paint splash flung in from the left (the file header's
 * decoration, CAR-388): a few thin flung lines, two blobs on the left edge
 * and drops thinning out to the right. Deterministic: the same seed (a
 * file's path) always draws the same splash, in three brand hues the seed
 * picks. Brand colours only, never a review colour (green, red, yellow
 * pending, violet crossed off mean something; brand paint is decoration).
 *
 * Shapes are data (token names and path strings) so the component stays a
 * plain renderer and a variant (a dried stain, CAR-389) can draw from the
 * same seed with options of its own.
 */

/** The brand hues, in the wheel order the palette picks from. */
export const BRAND_COLORS = [
	"magenta",
	"orange",
	"yellow",
	"teal",
	"violet",
] as const;
export type BrandColor = (typeof BRAND_COLORS)[number];

export type SplashShape =
	| { kind: "stroke"; d: string; color: BrandColor; width: number }
	| { kind: "blob"; d: string; color: BrandColor }
	| { kind: "drop"; cx: number; cy: number; r: number; color: BrandColor };

export interface Splash {
	width: number;
	height: number;
	colors: readonly BrandColor[];
	shapes: SplashShape[];
}

export interface SplashOptions {
	/** The drawing's box (viewBox units; the SVG stretches to its slot). */
	width?: number;
	height?: number;
}

/** FNV-1a of the text, mapped into the generator's 1…2^31−2 seed range. */
export function splashSeed(text: string): number {
	let h = 2166136261;
	for (const c of text) {
		h ^= c.charCodeAt(0);
		h = Math.imul(h, 16777619);
	}
	return ((h >>> 0) % 2147483646) + 1;
}

/** Park–Miller: small, seedable, the same in every browser. */
export function seededRandom(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s * 16807) % 2147483647;
		return s / 2147483647;
	};
}

/** Three brand hues from one draw: a hue and the two across the wheel from it. */
export function splashPalette(r: () => number): BrandColor[] {
	const k = Math.floor(r() * BRAND_COLORS.length);
	return [brand(k), brand(k + 2), brand(k + 3)];
}

/** The `i`th of `colors`, wrapping (never undefined). */
function brand(i: number, colors: readonly BrandColor[] = BRAND_COLORS) {
	return colors[i % colors.length] as BrandColor;
}

const f = (n: number) => n.toFixed(1);

/** A lumpy closed blob of `n` points around (cx, cy), as quadratic curves. */
export function blobPath(
	r: () => number,
	cx: number,
	cy: number,
	rad: number,
	n = 9,
	squash = 1,
): string {
	const p: { x: number; y: number }[] = [];
	for (let i = 0; i < n; i++) {
		const a = (i / n) * Math.PI * 2;
		const rr = rad * (0.65 + r() * 0.6);
		p.push({ x: cx + Math.cos(a) * rr, y: cy + Math.sin(a) * rr * squash });
	}
	const at = (i: number) => p[(i + n) % n] ?? { x: cx, y: cy };
	let d = `M${f((at(-1).x + at(0).x) / 2)} ${f((at(-1).y + at(0).y) / 2)}`;
	for (let i = 0; i < n; i++) {
		const a = at(i);
		const b = at(i + 1);
		d += `Q${f(a.x)} ${f(a.y)} ${f((a.x + b.x) / 2)} ${f((a.y + b.y) / 2)}`;
	}
	return `${d}Z`;
}

/** The splash for a seed (use `splashSeed(path)`). */
export function makeSplash(seed: number, options: SplashOptions = {}): Splash {
	const W = options.width ?? 420;
	const H = options.height ?? 44;
	const r = seededRandom(seed);
	const colors = splashPalette(r);
	const shapes: SplashShape[] = [];
	// Flung lines from past the left edge, wandering right.
	for (let i = 0; i < 5; i++) {
		const color = brand(i, colors);
		let x = -5;
		let y = H * (0.1 + r() * 0.8);
		let d = `M${x} ${f(y)}`;
		const len = W * (0.3 + r() * 0.45);
		while (x < len) {
			const nx = x + 10 + r() * 28;
			const ny = Math.max(2, Math.min(H - 2, y + (r() - 0.5) * H * 0.9));
			d += `Q${f((x + nx) / 2)} ${f(y + (r() - 0.5) * H)} ${f(nx)} ${f(ny)}`;
			x = nx;
			y = ny;
		}
		shapes.push({ kind: "stroke", d, color, width: 0.7 + r() * 1.3 });
	}
	// Two blobs on the left edge, where the paint hit.
	for (let i = 0; i < 2; i++) {
		const color = brand(i, colors);
		const cx = -10 + r() * 8;
		const cy = H * (0.25 + r() * 0.5);
		const rad = H * (0.22 + r() * 0.12);
		shapes.push({ kind: "blob", d: blobPath(r, cx, cy, rad, 10), color });
	}
	// Drops, fewer and smaller to the right.
	for (let i = 0; i < 40; i++) {
		const t = r() ** 1.8;
		const x = t * W * 0.75;
		const size = (1 - t) * 4.5 * (0.3 + r());
		const color = brand(Math.floor(r() * colors.length), colors);
		const y = 2 + r() * (H - 4);
		if (size > 2.2 && r() > 0.5) {
			shapes.push({ kind: "blob", d: blobPath(r, x, y, size, 7), color });
		} else {
			shapes.push({
				kind: "drop",
				cx: x,
				cy: y,
				r: Math.max(0.6, size),
				color,
			});
		}
	}
	return { width: W, height: H, colors, shapes };
}
