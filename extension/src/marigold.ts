/**
 * The marigold that opens on the icon when the turn count rises (CAR-413):
 * CAR-401's drawing (src/web/brand/bloomRules.ts), its CSS-var fills
 * resolved to hex since a canvas can't read them, as frames on the icon's
 * 32 px grid. Pure: iconDraw.ts paints a frame.
 */
import { marigoldPetals } from "../../src/web/brand/bloomRules";

/** The pop's length (ms). */
export const BLOOM_MS = 650;
/** How far into the pop (0..1) the badge's number swaps. */
export const BLOOM_SWAP_AT = 0.35;

/**
 * The fills' hex. The four tokens are src/web/index.css's; the middle ring
 * is `color-mix(in oklab, orange, yellow)` and the heart `color-mix(in
 * oklab, orange 60%, violet)`, resolved once (marigold.test.ts recomputes
 * them, so a token change breaks it).
 */
export const MARIGOLD_HEX: Record<string, string> = {
	"var(--color-orange)": "#f17d25",
	"var(--color-yellow)": "#f5b625",
	"var(--color-magenta)": "#ee1f91",
	"var(--color-teal)": "#06c5c0",
	"var(--color-violet)": "#733bf6",
	"var(--bloom-middle)": "#f49a25",
	"var(--bloom-heart)": "#b97495",
};

const hexOf = (fill: string): string => MARIGOLD_HEX[fill] ?? "#f17d25";

/** Where the bloom sits on the 32 grid: round where Chrome's badge is. */
export const BLOOM_CENTER = { x: 20, y: 24 } as const;
/** The full bloom's radius on the 32 grid. */
const FULL_RADIUS = 18;
/** The five loose petals' fills (the mockup's), fanned upward from the center. */
const FLY_FILLS = [
	"var(--color-orange)",
	"var(--color-yellow)",
	"var(--color-magenta)",
	"var(--bloom-middle)",
	"var(--color-teal)",
];
/** Their reach at the end (32 grid px), sideways stretch, and ellipse radii. */
export const FLY = { reach: 22, stretch: 1.3, rx: 3.2, ry: 1.6 } as const;

interface BloomPetal {
	cx: number;
	cy: number;
	rx: number;
	ry: number;
	rotate: number;
	fill: string;
}

export interface BloomFrame {
	/** The rings' radius as a fraction of FULL_RADIUS (0.2 at the start). */
	scale: number;
	/** Radians the whole bloom is turned by (unwinding to 0 as it opens). */
	turn: number;
	/** The rings' and heart's opacity. */
	opacity: number;
	/** The three rings at this frame's radius, around (0, 0). */
	petals: BloomPetal[];
	heart: { r: number; fill: string };
	/** The five loose petals, offsets from the center, at this frame's reach. */
	flying: (BloomPetal & { dx: number; dy: number; opacity: number })[];
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** The bloom `t` (0..1) into its run. */
export function bloomFrame(t: number): BloomFrame {
	const k = clamp01(t);
	const open = k < BLOOM_SWAP_AT ? k / BLOOM_SWAP_AT : 1;
	const fade = k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3;
	const scale = 0.2 + 0.88 * Math.min(1, open * 1.1);
	const r = FULL_RADIUS * scale;
	const flyOpacity = k < 0.2 ? k / 0.2 : fade;
	return {
		scale,
		turn: (-50 * (1 - open) * Math.PI) / 180,
		opacity: Math.max(0, Math.min(1, open * 1.4) * fade),
		petals: marigoldPetals(r).map((p) => ({ ...p, fill: hexOf(p.fill) })),
		heart: { r: r * 0.2, fill: hexOf("var(--bloom-heart)") },
		flying: FLY_FILLS.map((fill, i) => {
			const a = -Math.PI / 2 + (i - 2) * 0.55;
			const d = FLY.reach * k;
			return {
				cx: 0,
				cy: 0,
				dx: Math.cos(a) * d * FLY.stretch,
				dy: Math.sin(a) * d,
				rx: FLY.rx,
				ry: FLY.ry,
				rotate: (a * 180) / Math.PI,
				fill: hexOf(fill),
				opacity: Math.max(0, flyOpacity),
			};
		}),
	};
}
