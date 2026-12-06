import { type ReactNode, useId } from "react";

/**
 * Flair (CAR-407): a small spray of petals in each corner of an avatar's
 * square, the logo's own paint drop (`logo.svg`'s splash path, LOGO_DROP):
 * one along the corner's diagonal and a smaller one either side, fanned
 * out a little. Each points out from the avatar: its round end tucked
 * against the face, its tip out in the corner, in the gap between the
 * round avatar and its square box. A corner's three share a brand colour,
 * going round the square (magenta, orange, yellow, violet) from a
 * per-person start. The drops are clipped to outside the face, so none ever covers
 * it, and sized so that none leaves the square: nothing moves, nothing
 * overflows. Decoration only: it never stands for a state and takes no
 * clicks.
 *
 * The owner, 2026-12-04: "Maybe let's add just a small petal like the one
 * that appears on the logo, one in each corner?"; 2026-12-05: "Can we try
 * adding two smaller petals on either side of each petal, with the same
 * color?"
 */

/**
 * The logo's paint drop, exactly as `logo.svg` draws it (a test holds the
 * two the same): its tip at the origin, its round end along +y, a circle
 * of radius 6.4 centred at (0, 11.4).
 */
export const LOGO_DROP =
	"M0 0C2.6 3.4 6.4 7.2 6.4 11.4A6.4 6.4 0 0 1-6.4 11.4C-6.4 7.2-2.6 3.4 0 0Z";
/** The drop's round end: its centre along +y, and its radius. */
const DROP_BELLY = { at: 11.4, r: 6.4 };

/** Where a halo sits, beyond its avatar's size. */
export interface HaloFit {
	/**
	 * A ring this many px wide round the avatar (the viewer's accent "you"
	 * ring): the petals start outside it and reach out to a square round
	 * it, past the avatar's own box (ink only, no layout).
	 */
	ring?: number;
}

type Paint = "orange" | "yellow" | "magenta" | "violet";

/** The corners' colours, round the square as on the logo's ring. */
const RING: Paint[] = ["magenta", "orange", "yellow", "violet"];

interface Drop {
	/** The tip, out in the corner. */
	x: number;
	y: number;
	/** Degrees: the drop's +y (tip to round end) turned to point at the face. */
	angle: number;
	scale: number;
	paint: Paint;
	/** One of the two smaller drops either side of the corner's main one. */
	side: boolean;
}

interface HaloShape {
	drops: Drop[];
	/** The face's radius: drops show only outside it (the clip). */
	face: number;
	/** The square's half side the drops stay inside. */
	edge: number;
	/** The main drop's round end: its centre's distance along the diagonal, its radius. */
	belly: { at: number; r: number };
	/** The main drop's tip: its distance along the diagonal. */
	tip: number;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** A login's small variation: where the colours start round the square. */
export function haloSeed(login: string): number {
	let h = 0;
	for (const ch of login.toLowerCase())
		h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
	return h;
}

/** The four corners: top-right, bottom-right, bottom-left, top-left. */
const CORNERS: [number, number][] = [
	[1, -1],
	[1, 1],
	[-1, 1],
	[-1, -1],
];

const shapes = new Map<string, HaloShape>();

/** The side drops' size against the main one's, before fitting. */
const SIDE = 0.7;
/**
 * The side drops spring from the rim just off the diagonal (SPREAD
 * degrees) and splay out (SPLAY more), so their tips stand clear of the
 * main drop's sides instead of hiding under it.
 */
const SPREAD = 4;
const SPLAY = 26;
/** The main drop's share of the room it has, leaving the side ones theirs. */
const MAIN_SHARE = 0.7;

/** A drop's tip and round end, rooted at `root` and pointing along `deg`. */
function place(
	root: { x: number; y: number },
	deg: number,
	scale: number,
): { tip: { x: number; y: number }; belly: { x: number; y: number } } {
	const rad = (deg * Math.PI) / 180;
	const along = (d: number) => ({
		x: root.x + Math.cos(rad) * d,
		y: root.y + Math.sin(rad) * d,
	});
	return {
		belly: along(DROP_BELLY.r * scale),
		tip: along((DROP_BELLY.r + DROP_BELLY.at) * scale),
	};
}

/**
 * The largest scale (at most `limit`) at which a drop rooted at `root`
 * and pointing along `deg` keeps its tip and its round end inside the
 * square's edges.
 */
function fitScale(
	root: { x: number; y: number },
	deg: number,
	edge: number,
	limit: number,
): number {
	const fits = (s: number) => {
		const { tip, belly } = place(root, deg, s);
		const br = DROP_BELLY.r * s;
		return (
			Math.abs(tip.x) <= edge &&
			Math.abs(tip.y) <= edge &&
			Math.abs(belly.x) + br <= edge &&
			Math.abs(belly.y) + br <= edge
		);
	};
	let s = limit;
	while (s > 0.01 && !fits(s)) s *= 0.97;
	return s;
}

/**
 * The drops for an avatar `size` px wide, three to a corner: the main one
 * along the diagonal and a smaller one either side of it, all in the
 * corner's colour, each pointing out with its round end against the face
 * (the main one tucked a little behind it, that bit hidden by the clip)
 * and its tip out in the corner, as large as the corner allows. With a
 * `fit.ring`, they start outside the ring instead.
 */
export function haloShape(
	size: number,
	fit: HaloFit = {},
	seed = 0,
): HaloShape {
	const ring = fit.ring ?? 0;
	const id = `${size}:${ring}:${seed % RING.length}`;
	const cached = shapes.get(id);
	if (cached) return cached;
	const r = size / 2;
	// The face (and any ring round it) the drops keep clear of, and the
	// square they stay inside: the avatar's own, by a hair; round a ring,
	// the square just round it.
	const clear = ring ? r + ring + 0.3 : r;
	const edge = ring ? clear : r - 0.3;
	const inner = ring ? clear : r - 0.6;
	const rim = clear + 0.2;
	const toward = (deg: number, d: number) => ({
		x: Math.cos((deg * Math.PI) / 180) * d,
		y: Math.sin((deg * Math.PI) / 180) * d,
	});
	// In the top-right corner (−45°), mirrored to the others.
	const root = toward(-45, inner);
	const main = fitScale(root, -45, edge, 1) * MAIN_SHARE;
	const sideRoot = (turn: number) => toward(-45 + turn, rim);
	const side = Math.min(
		fitScale(sideRoot(-SPREAD), -45 - SPREAD - SPLAY, edge, main * SIDE),
		fitScale(sideRoot(SPREAD), -45 + SPREAD + SPLAY, edge, main * SIDE),
	);
	const drops = CORNERS.flatMap(([sx, sy], i) => {
		const paint = RING[(i + seed) % RING.length] as Paint;
		const mirror = (p: { x: number; y: number }) => ({
			x: sx * p.x,
			y: -sy * p.y,
		});
		// A direction in the top-right corner, mirrored into this one.
		const into = (deg: number) => {
			const p = mirror(toward(deg, 1));
			return (Math.atan2(p.y, p.x) * 180) / Math.PI;
		};
		const drop = (
			from: { x: number; y: number },
			deg: number,
			scale: number,
			isSide: boolean,
		): Drop => {
			const at = mirror(from);
			const dir = into(deg);
			const { tip } = place(at, dir, scale);
			return {
				x: round(tip.x),
				y: round(tip.y),
				// The path's +y (90° in screen terms) turned to face the root.
				angle: round(dir + 90),
				scale: round(scale),
				paint,
				side: isSide,
			};
		};
		// The side ones first: the main drop is drawn over where they meet.
		return [
			drop(sideRoot(-SPREAD), -45 - SPREAD - SPLAY, side, true),
			drop(sideRoot(SPREAD), -45 + SPREAD + SPLAY, side, true),
			drop(root, -45, main, false),
		];
	});
	const belly = inner + DROP_BELLY.r * main;
	const shape = {
		drops,
		face: round(clear + 0.25),
		edge: round(edge),
		belly: { at: round(belly), r: round(DROP_BELLY.r * main) },
		tip: round(belly + DROP_BELLY.at * main),
	};
	shapes.set(id, shape);
	return shape;
}

const PAINT: Record<Paint, string> = {
	violet: "fill-violet",
	orange: "fill-orange",
	yellow: "fill-yellow",
	magenta: "fill-magenta",
};

/**
 * The four drops. The SVG is the avatar's own box; the drops are clipped
 * to outside the face (`data-clip` is the clip's face radius, for tests).
 */
export function AvatarHalo(props: {
	size: number;
	seed?: number;
	fit?: HaloFit;
}) {
	const clip = useId();
	const { drops, face, edge } = haloShape(props.size, props.fit, props.seed);
	const c = props.size / 2;
	const ring = (props.fit?.ring ?? 0) > 0;
	// The square with the face cut out: drops show only in between.
	const room = `M${-edge} ${-edge}H${edge}V${edge}H${-edge}Z M${face} 0A${face} ${face} 0 1 0 ${-face} 0A${face} ${face} 0 1 0 ${face} 0Z`;
	return (
		<svg
			aria-hidden
			focusable="false"
			data-testid="avatar-halo"
			width={props.size}
			height={props.size}
			viewBox={`${-c} ${-c} ${props.size} ${props.size}`}
			// Round a ring the drops reach past the avatar's box: ink only.
			overflow={ring ? "visible" : undefined}
			className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
		>
			<defs>
				<clipPath id={clip}>
					<path d={room} clipRule="evenodd" />
				</clipPath>
			</defs>
			<g clipPath={`url(#${clip})`} data-clip={face}>
				{drops.map((d) => (
					<path
						key={`${d.x},${d.y}`}
						d={LOGO_DROP}
						transform={`translate(${d.x} ${d.y}) rotate(${d.angle}) scale(${d.scale})`}
						data-mark="petal"
						data-side={d.side || undefined}
						data-paint={d.paint}
						// A hairline in the canvas colour parts each drop from the
						// one it overlaps (the main one, drawn last, over its sides).
						strokeWidth={0.6}
						vectorEffect="non-scaling-stroke"
						className={`${PAINT[d.paint]} stroke-canvas`}
					/>
				))}
			</g>
		</svg>
	);
}

/**
 * An avatar with a petal in each corner: a box of the avatar's own size
 * (so nothing around it moves), the drops drawn in that box's corners.
 */
export function Haloed(props: {
	size: number;
	/** haloSeed of the person's login. */
	seed?: number;
	fit?: HaloFit;
	/** Leave it off. */
	off?: boolean;
	children: ReactNode;
}) {
	if (props.off) return <>{props.children}</>;
	return (
		<span
			data-testid="haloed"
			className="relative inline-flex shrink-0"
			style={{ width: props.size, height: props.size }}
		>
			{props.children}
			<AvatarHalo size={props.size} seed={props.seed} fit={props.fit} />
		</span>
	);
}
