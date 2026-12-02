/**
 * The petal burst (CAR-404): petals, dots and four-point stars thrown from
 * a button on the reviewer's press that posts to GitHub (a reply, a new
 * comment, a verdict, a Retry of one). It plays on the press, not on
 * GitHub's answer (the owner, 2026-12-02: "the burst should happen upon
 * click, not when confirmed"): a write that then fails says so in its own
 * notice. Decoration only, skipped under reduced motion. Shown by
 * `PetalBursts` (one fixed layer), gone after BURST_MS.
 */

/** How long a burst shows (its animation's length, then it's dropped). */
export const BURST_MS = 450;

/** A box in the viewport: a burst's centre and its button's size. */
export interface Place {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** A burst on screen. */
export interface Burst extends Place {
	id: number;
	seed: string;
	/** The control pressed: once the press's re-render has settled, the burst sits on it. */
	el: Element;
}

/**
 * Where the control is now (the press may move it: a reply box clears and
 * shrinks), or null once it is gone or hidden (Comment closes its
 * composer): the burst then stays where it was pressed.
 */
export function placeOf(el: Element): Place | null {
	if (!el.isConnected) return null;
	const r = el.getBoundingClientRect();
	if (r.width === 0 && r.height === 0) return null;
	return {
		x: r.left + r.width / 2,
		y: r.top + r.height / 2,
		width: r.width,
		height: r.height,
	};
}

const reduced = () =>
	typeof window !== "undefined" &&
	window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

let bursts: readonly Burst[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const changed = () => {
	for (const l of listeners) l();
};

/** The bursts showing now (useSyncExternalStore). */
export const burstsNow = (): readonly Burst[] => bursts;

export function subscribeBursts(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * Throws a burst from `el` (the control pressed), for BURST_MS. None
 * under reduced motion, nor without a shown control. `seed`: the same
 * kind of button always throws the same burst.
 */
export function petalBurst(el: Element | null | undefined, seed: string): void {
	if (!el || typeof window === "undefined" || reduced()) return;
	const place = placeOf(el);
	if (!place) return;
	const id = nextId++;
	bursts = [...bursts, { id, seed, el, ...place }];
	changed();
	setTimeout(() => {
		bursts = bursts.filter((b) => b.id !== id);
		changed();
	}, BURST_MS);
}

/** A small deterministic generator (mulberry32) from a string. */
function rngOf(seed: string): () => number {
	let h = 2166136261;
	for (let i = 0; i < seed.length; i++) {
		h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
	}
	let a = h >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The five brand colours, in order: decoration only. */
const BRAND = ["magenta", "orange", "yellow", "teal", "violet"] as const;
export type BrandColor = (typeof BRAND)[number];

export interface Particle {
	kind: "petal" | "dot" | "star";
	/** Where it lands, from the button's centre. */
	x: number;
	y: number;
	/** Where its streak starts, from the button's centre. */
	sx: number;
	sy: number;
	/** Degrees: a petal points away from the button. */
	angle: number;
	/** A dot's radius. */
	r: number;
	color: BrandColor;
}

/** How many shapes a burst throws. */
export const PARTICLES = 26;

/**
 * The burst's shapes (the mockup's card 13): every third a petal, a dot or
 * a star, around the button, wider than tall, from its edge outwards.
 */
export function particlesOf(
	seed: string,
	width: number,
	height: number,
): Particle[] {
	const r = rngOf(seed);
	// A wide button (a verdict on a phone's full row) throws no further than a small one would far.
	const w = Math.min(width, 160);
	const h = Math.min(height, 60);
	const out: Particle[] = [];
	for (let i = 0; i < PARTICLES; i++) {
		const a = r() * Math.PI * 2;
		const d = w * 0.42 + 18 + r() * 60;
		const cos = Math.cos(a);
		const sin = Math.sin(a);
		const kind = i % 3 === 0 ? "petal" : i % 3 === 1 ? "dot" : "star";
		out.push({
			kind,
			x: cos * d * 1.25,
			y: sin * d * 0.7,
			sx: cos * w * 0.38,
			sy: sin * h * 0.75,
			angle: (a * 180) / Math.PI,
			r: kind === "dot" ? 2 + r() * 3 : 0,
			color: BRAND[i % BRAND.length] as BrandColor,
		});
	}
	return out;
}
