import { type ReactNode, useId } from "react";

/**
 * Flair (CAR-407): one small petal in each corner of an avatar's square,
 * the logo's own paint drop (`logo.svg`'s splash path, LOGO_DROP). Each
 * points out from the avatar along its corner's diagonal: its round end
 * tucked against the face, its tip out in the corner, in the gap between
 * the round avatar and its square box. Each is in a brand colour, going
 * round the square (magenta, orange, yellow, violet) from a per-person
 * start. The drops are clipped to outside the face, so none ever covers
 * it, and sized so that none leaves the square: nothing moves, nothing
 * overflows. Decoration only: it never stands for a state and takes no
 * clicks.
 *
 * The owner, 2026-12-04: "Maybe let's add just a small petal like the one
 * that appears on the logo, one in each corner?"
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
	/** Reserved: the drop is the same at every size. */
	simple?: boolean;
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
}

interface HaloShape {
	drops: Drop[];
	/** The face's radius: drops show only outside it (the clip). */
	face: number;
	/** The square's half side the drops stay inside. */
	edge: number;
	/** Each drop's round end: its centre's distance along the diagonal, its radius. */
	belly: { at: number; r: number };
	/** Each drop's tip: its distance along the diagonal. */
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

/**
 * The drops for an avatar `size` px wide: the round end tucked a little
 * behind the face's rim (that bit hidden by the clip), the tip out along
 * the diagonal, the drop as large as the corner allows.
 */
export function haloShape(
	size: number,
	_fit: HaloFit = {},
	seed = 0,
): HaloShape {
	const id = `${size}:${seed % RING.length}`;
	const cached = shapes.get(id);
	if (cached) return cached;
	const r = size / 2;
	// Inside the square by a hair (antialiasing included).
	const edge = r - 0.3;
	// The round end's inner rim, tucked this far behind the face.
	const tuck = 0.6;
	// Along the diagonal the drop spans 6.4·s + 11.4·s (round end's radius,
	// then on to the tip) from its inner rim at r − tuck; the tip may reach
	// the corner, edge·√2.
	const span = DROP_BELLY.r + DROP_BELLY.at;
	let scale = (edge * Math.SQRT2 - (r - tuck)) / span;
	// And the round end's sides stay inside both edges.
	while (
		(r - tuck + DROP_BELLY.r * scale) * Math.SQRT1_2 + DROP_BELLY.r * scale >
		edge
	)
		scale *= 0.97;
	const belly = r - tuck + DROP_BELLY.r * scale;
	const tip = belly + DROP_BELLY.at * scale;
	const drops = CORNERS.map(([sx, sy], i) => {
		const diag = Math.atan2(sy, sx) * (180 / Math.PI);
		return {
			x: round(sx * tip * Math.SQRT1_2),
			y: round(sy * tip * Math.SQRT1_2),
			// The path's +y (90° in screen terms) turned to face the centre.
			angle: round(diag + 90),
			scale: round(scale),
			paint: RING[(i + seed) % RING.length] as Paint,
		};
	});
	const shape = {
		drops,
		face: round(r + 0.25),
		edge: round(edge),
		belly: { at: round(belly), r: round(DROP_BELLY.r * scale) },
		tip: round(tip),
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
						data-paint={d.paint}
						className={PAINT[d.paint]}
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
