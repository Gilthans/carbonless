/**
 * A Pollock-style paint splash flung in from the left (the file header's
 * decoration, CAR-388): a few thin flung lines, two blobs on the left edge
 * and drops thinning out to the right. Deterministic: the same seed (a
 * file's path) always draws the same splash, in three brand hues the seed
 * picks. Brand colours only, never a review colour (green, red, yellow
 * pending, violet crossed off mean something; brand paint is decoration).
 *
 * Shapes are data (token names and path strings) so the component stays a
 * plain renderer. A finished file's splash dries (CAR-389): the same seed's
 * splash settled into a stain, in the ok greens of the header's finished
 * wash (green means done there already), so it never adds a meaning.
 */

/** The brand hues, in the wheel order the palette picks from. */
export const BRAND_COLORS = [
	"magenta",
	"orange",
	"yellow",
	"teal",
	"violet",
] as const;
type BrandColor = (typeof BRAND_COLORS)[number];

/** A dried stain's greens: the finished header's own (its edge and icon). */
export const DRIED_COLORS = ["ok-fill", "ok"] as const;

type DriedColor = (typeof DRIED_COLORS)[number];
type SplashColor = BrandColor | DriedColor;

type SplashShape =
	| { kind: "stroke"; d: string; color: SplashColor; width: number }
	| { kind: "blob"; d: string; color: SplashColor }
	| { kind: "drop"; cx: number; cy: number; r: number; color: SplashColor };

export interface Splash {
	width: number;
	height: number;
	dried: boolean;
	colors: readonly SplashColor[];
	shapes: SplashShape[];
}

export interface SplashOptions {
	/** The drawing's box (viewBox units; the SVG stretches to its slot). */
	width?: number;
	height?: number;
	/**
	 * The finished file's stain: no flung lines, two drops in three,
	 * flattened blobs (the edge ones moved onto the canvas and spread), in
	 * greens. It makes the same draws in the same order, so a file's stain
	 * is its splash, settled.
	 */
	dried?: boolean;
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
function seededRandom(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s * 16807) % 2147483647;
		return s / 2147483647;
	};
}

/** Three brand hues from one draw: a hue and the two across the wheel from it. */
function splashPalette(r: () => number): BrandColor[] {
	const k = Math.floor(r() * BRAND_COLORS.length);
	return [k, k + 2, k + 3].map((i) => pick(i, BRAND_COLORS));
}

/** The `i`th of `colors`, wrapping (never undefined). */
function pick<C extends SplashColor>(i: number, colors: readonly C[]): C {
	return colors[i % colors.length] as C;
}

/** Whole viewBox units: at 44px tall a tenth is invisible, and halves the text. */
const f = (n: number) => String(Math.round(n));

/** A lumpy closed blob of `n` points around (cx, cy), as quadratic curves. */
function blobPath(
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
	const dried = options.dried ?? false;
	const r = seededRandom(seed);
	// Drawn either way, so the dried stain's draws match the splash's.
	const palette = splashPalette(r);
	const colors: readonly SplashColor[] = dried ? DRIED_COLORS : palette;
	const paint = (i: number) => pick(i, colors);
	const shapes: SplashShape[] = [];
	// Flung lines from past the left edge, wandering right (dried: gone,
	// their draws still made).
	for (let i = 0; i < 5; i++) {
		const color = paint(i);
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
		const width = Math.round((0.7 + r() * 1.3) * 10) / 10;
		if (!dried) shapes.push({ kind: "stroke", d, color, width });
	}
	// Two blobs on the left edge, where the paint hit. Dried, they settle
	// onto the canvas as wide flat pools, wholly inside it (its left edge is
	// past the header's leading controls; a pool cut flat there looks wrong).
	for (let i = 0; i < 2; i++) {
		const color = paint(i);
		const cx = -10 + r() * 8;
		const cy = H * (0.25 + r() * 0.5);
		const rad = H * (0.22 + r() * 0.12);
		const pool = rad * 1.7;
		const d = dried
			? blobPath(r, cx + 10 + pool * 1.25 + i * W * 0.16, cy, pool, 10, 0.45)
			: blobPath(r, cx, cy, rad, 10);
		shapes.push({ kind: "blob", d, color });
	}
	// Drops, fewer and smaller to the right (20: a 500-file PR's headers
	// stay light in the DOM).
	for (let i = 0; i < 20; i++) {
		const t = r() ** 1.8;
		const x = t * W * 0.75;
		const size = (1 - t) * 4.5 * (0.3 + r());
		const color = paint(Math.floor(r() * palette.length));
		const y = 2 + r() * (H - 4);
		// Dried: two drops in three, the blobs among them flattened.
		const keep = !dried || i % 3 !== 2;
		if (size > 2.2 && r() > 0.5) {
			const d = dried
				? blobPath(r, x, y, size * 1.3, 7, 0.6)
				: blobPath(r, x, y, size, 7);
			if (keep) shapes.push({ kind: "blob", d, color });
		} else if (keep) {
			shapes.push({
				kind: "drop",
				cx: Math.round(x),
				cy: Math.round(y),
				r: Math.round(Math.max(dried ? 0.9 : 0.6, size) * 10) / 10,
				color,
			});
		}
	}
	return { width: W, height: H, dried, colors, shapes };
}

const byPath = new Map<string, Splash>();

/**
 * A path's splash (or its dried stain), drawn once per page: headers
 * remount, and a path's drawing never changes. Keyed by path and variant.
 * Bounded so a long session can't grow it forever.
 */
export function splashForPath(path: string, dried = false): Splash {
	const key = `${dried ? "d" : "b"}\0${path}`;
	let splash = byPath.get(key);
	if (!splash) {
		if (byPath.size >= 5000) byPath.clear();
		splash = makeSplash(splashSeed(path), { dried });
		byPath.set(key, splash);
	}
	return splash;
}
