/**
 * The petal burst (CAR-404): petals, dots and four-point stars thrown from
 * a button once GitHub has taken what it sent (a reply, a new comment, a
 * verdict). Decoration only: never on a failed or refused write, never on
 * a resend the reviewer didn't press on this page, skipped under reduced
 * motion. Shown by `PetalBursts` (one fixed layer), gone after BURST_MS.
 */

/** How long a burst shows (its animation's length, then it's dropped). */
export const BURST_MS = 450;

/**
 * A write landing later than this after its press lands quietly: a burst
 * that far from the reviewer's action would read as a poll's animation
 * (a send and the first transient resends fit in it).
 */
export const LATE_MS = 10_000;

/** Where a press happened: the button, and its box at the press. */
export interface BurstAnchor {
	/** The button pressed; it may have unmounted by the time GitHub answers. */
	el: Element | null;
	/** Its box in the viewport at the press. */
	rect: { left: number; top: number; width: number; height: number };
	/** The window's scroll at the press: a later burst follows the page. */
	scrollX: number;
	scrollY: number;
	/** Seeds the shapes: the same button throws the same burst. */
	seed: string;
	/** When it was pressed (Date.now()): a late landing throws nothing. */
	at: number;
	/** The page it was pressed on: on another one now, nothing. */
	path: string;
}

/** A burst on screen: its centre and the button's width, in the viewport. */
export interface Burst {
	id: number;
	x: number;
	y: number;
	width: number;
	height: number;
	seed: string;
}

/** The press, kept for the burst its write may earn (none without a button). */
export function anchorOf(
	el: Element | null | undefined,
	seed: string,
): BurstAnchor | undefined {
	if (!el || typeof window === "undefined") return undefined;
	const r = el.getBoundingClientRect();
	return {
		el,
		rect: { left: r.left, top: r.top, width: r.width, height: r.height },
		scrollX: window.scrollX,
		scrollY: window.scrollY,
		seed,
		at: Date.now(),
		path: window.location.pathname,
	};
}

/**
 * Where the burst goes: the button where it is now if it is still shown,
 * else where it was pressed, moved with the page's scroll since.
 */
export function placeOf(
	a: BurstAnchor,
	scroll: { x: number; y: number },
): Omit<Burst, "id" | "seed"> {
	const el = a.el;
	if (el?.isConnected) {
		const r = el.getBoundingClientRect();
		if (r.width > 0 && r.height > 0) {
			return {
				x: r.left + r.width / 2,
				y: r.top + r.height / 2,
				width: r.width,
				height: r.height,
			};
		}
	}
	const { left, top, width, height } = a.rect;
	return {
		x: left + width / 2 - (scroll.x - a.scrollX),
		y: top + height / 2 - (scroll.y - a.scrollY),
		width,
		height,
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
 * Throws a burst from the press's button, for BURST_MS: none under reduced
 * motion, after LATE_MS, or once the page is another than the press's.
 */
export function petalBurst(anchor: BurstAnchor | undefined): void {
	if (!anchor || typeof window === "undefined" || reduced()) return;
	if (Date.now() - anchor.at > LATE_MS) return;
	if (window.location.pathname !== anchor.path) return;
	const place = placeOf(anchor, { x: window.scrollX, y: window.scrollY });
	const id = nextId++;
	bursts = [...bursts, { id, seed: anchor.seed, ...place }];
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
