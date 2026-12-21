/**
 * The marigold bloom (CAR-401): a small one on a file header's expand toggle
 * when the reviewer's own mark finishes the file, a big one at the end of
 * the review's meter when their mark brings the review to 100%.
 *
 * Only the reviewer's own action in this tab blooms, never a load, a
 * reload, a poll or another tab's marks: every mark this tab makes is
 * noted here (`noteOwnMark`, from useSetStates' save), and a finish blooms
 * only when such a mark landed just before it (`watchFinish`).
 */

/** How long after an own mark a finish still counts as its doing (ms). */
export const OWN_MARK_WINDOW_MS = 3_000;
/** The small bloom's run (ms). */
export const FILE_BLOOM_MS = 450;
/** The big bloom's run (ms). */
export const REVIEW_BLOOM_MS = 1_000;
/** Between small blooms that start together (several files at once). */
export const BLOOM_STAGGER_MS = 80;

const marksAt = new Map<string, number>();
let anyMarkAt = Number.NEGATIVE_INFINITY;

/** This tab's reviewer just marked something in `path`. */
export function noteOwnMark(path: string, at = performance.now()): void {
	marksAt.set(path, at);
	anyMarkAt = at;
}

/** When this tab last marked `path` (any file without one); -∞ if never. */
export function lastOwnMark(path?: string): number {
	if (path === undefined) return anyMarkAt;
	return marksAt.get(path) ?? Number.NEGATIVE_INFINITY;
}

/** For tests: forget every mark. */
export function resetOwnMarks(): void {
	marksAt.clear();
	anyMarkAt = Number.NEGATIVE_INFINITY;
	nextSlot = Number.NEGATIVE_INFINITY;
}

/**
 * What a watcher remembers between looks: the state it last saw (undefined
 * before the first look, a load) and the own mark its last bloom used.
 */
export interface FinishWatch {
	done: boolean | undefined;
	used: number;
	/** The view it was seen in (the since view, Ignore whitespace). */
	view?: string;
}

export const FRESH_WATCH: FinishWatch = {
	done: undefined,
	used: Number.NEGATIVE_INFINITY,
};

/**
 * One look at a file's (or the review's) finished state: it blooms when it
 * was seen unfinished and is finished now, and an own mark not used by an
 * earlier bloom landed within the window. A first look never blooms (a
 * page load at done), nor does a finish no own mark explains (a poll,
 * another tab). The mark is used up: a recount that flickers right after
 * (pending, then done again) doesn't bloom twice. A look in another `view`
 * (the since view, Ignore whitespace switched) is a first look again: what
 * a switch finishes, no mark did.
 */
export function watchFinish(
	prev: FinishWatch,
	done: boolean,
	markAt: number,
	now: number,
	view?: string,
): { watch: FinishWatch; bloom: boolean } {
	const seen = prev.view === view ? prev.done : undefined;
	const bloom =
		seen === false &&
		done &&
		markAt > prev.used &&
		now - markAt <= OWN_MARK_WINDOW_MS;
	return { watch: { done, used: bloom ? markAt : prev.used, view }, bloom };
}

let nextSlot = Number.NEGATIVE_INFINITY;

/** The delay before a small bloom starting now: staggered after the last one's. */
export function bloomDelay(now = performance.now()): number {
	const delay = Math.max(0, nextSlot - now);
	nextSlot = now + delay + BLOOM_STAGGER_MS;
	return delay;
}

/** Whether the reviewer asked for less motion: then nothing blooms. */
export function reducedMotion(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/** A seeded generator in [0, 1): the same seed draws the same bloom. */
function rng(seed: number): () => number {
	let s = seed % 2147483647;
	if (s <= 0) s += 2147483646;
	return () => {
		s = (s * 16807) % 2147483647;
		return (s - 1) / 2147483646;
	};
}

/** A stable seed for a string (a file's path). */
export function seedOf(text: string): number {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) {
		h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	}
	return (h >>> 0) % 2147483646 || 1;
}

/** The marigold's colours: brand tokens, mixed for its middle ring and heart. */
const MARIGOLD = {
	outer: "var(--color-orange)",
	middle: "var(--bloom-middle)",
	inner: "var(--color-yellow)",
	heart: "var(--bloom-heart)",
} as const;

/** The five brand colours, for the scattered petals. */
const BRAND = [
	"var(--color-magenta)",
	"var(--color-orange)",
	"var(--color-yellow)",
	"var(--color-teal)",
	"var(--color-violet)",
] as const;

export interface Petal {
	cx: number;
	cy: number;
	rx: number;
	ry: number;
	rotate: number;
	fill: string;
}

/**
 * A marigold of radius `r` around (0, 0): three rings of petals (14, 12
 * and 10) going orange to yellow inward, as the mockup draws it. The heart
 * is drawn on top by the caller (radius r × 0.2).
 */
export function marigoldPetals(r: number): Petal[] {
	const rings: [number, number, string][] = [
		[r, 14, MARIGOLD.outer],
		[r * 0.78, 12, MARIGOLD.middle],
		[r * 0.56, 10, MARIGOLD.inner],
	];
	const petals: Petal[] = [];
	for (const [rr, n, fill] of rings) {
		for (let i = 0; i < n; i++) {
			petals.push({
				cx: 0,
				cy: -rr * 0.55,
				rx: rr * 0.22,
				ry: rr * 0.5,
				rotate: (i * 360) / n + ((rr * 7) % 30),
				fill,
			});
		}
	}
	return petals;
}

/** A loose petal flying out of the bloom: where it lands, relative to the heart. */
export interface Flying {
	dx: number;
	dy: number;
	rx: number;
	ry: number;
	rotate: number;
	fill: string;
	opacity: number;
}

/** The small bloom's five loose petals, fanned upward (seeded by the file). */
export function miniPetals(seed: number): Flying[] {
	const r = rng(seed);
	const fills = [
		MARIGOLD.outer,
		MARIGOLD.inner,
		BRAND[0],
		MARIGOLD.middle,
		BRAND[3],
	];
	return fills.map((fill, i) => {
		const a = -Math.PI / 2 + (i - 2) * 0.55 + (r() - 0.5) * 0.3;
		const d = 22 + r() * 16;
		return {
			dx: Math.cos(a) * d * 1.4,
			dy: Math.sin(a) * d,
			rx: 3.6,
			ry: 1.8,
			rotate: r() * 180,
			fill,
			opacity: 1,
		};
	});
}

/**
 * The big bloom's sixty petals, scattered mostly down and across the page
 * from the meter's end (`reach`: how far the farthest may go, in px).
 */
export function scatterPetals(seed: number, reach = 580): Flying[] {
	const r = rng(seed);
	const warm = [MARIGOLD.outer, MARIGOLD.inner, MARIGOLD.middle];
	const out: Flying[] = [];
	for (let i = 0; i < 60; i++) {
		const a = r() * Math.PI * 2;
		const d = 60 + r() ** 0.7 * (reach - 60);
		out.push({
			dx: Math.cos(a) * d * 1.3,
			dy: Math.abs(Math.sin(a)) * d * 1.1 - 30,
			rx: 4 + r() * 4,
			ry: 2 + r() * 2,
			rotate: r() * 360,
			fill:
				i % 3 ? (warm[i % 3] ?? MARIGOLD.outer) : (BRAND[i % 5] ?? BRAND[0]),
			opacity: 0.55 + r() * 0.45,
		});
	}
	return out;
}
