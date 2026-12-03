import { type ReactNode, useId } from "react";

/**
 * Flair (CAR-407): an avatar as a small flower. The face is the flower's
 * centre and stays a full circle; in each corner of its square, petals
 * fan out from behind the face into the corner: three (two at 16px and
 * under), in a brand colour going round the square (magenta, orange,
 * yellow, violet, as on the logo's ring) from a per-person start. Every
 * petal is clipped to the room between the face circle and the square,
 * so nothing ever paints over a face and nothing leaves the avatar's
 * box: nothing moves, nothing overflows. Decoration only: it never
 * stands for a state and takes no clicks.
 *
 * The owner, 2026-12-03: "maybe let's add only 2-3 petals to each corner,
 * so the avatar as a whole looks like a small flower".
 */

/** Where a halo sits, beyond its avatar's size. */
export interface HaloFit {
	/** Two petals a corner, not three; default 16px and under. */
	simple?: boolean;
}

type Paint = "orange" | "yellow" | "magenta" | "violet";

/**
 * The corners' petal colours, round the square as on the logo's ring,
 * each with the colour of its middle petal (the person's in threads).
 */
const RING: [Paint, Paint][] = [
	["magenta", "yellow"],
	["orange", "magenta"],
	["yellow", "orange"],
	["violet", "magenta"],
];

interface Petal {
	x: number;
	y: number;
	rx: number;
	ry: number;
	/** Degrees, the long axis's turn from vertical. */
	angle: number;
	paint: Paint;
	/** The middle petal of its corner. */
	middle: boolean;
}

interface HaloShape {
	petals: Petal[];
	/** The face's radius: petals show only outside it (the clip). */
	face: number;
	/** The square's half side the petals stay inside. */
	edge: number;
}

const round = (n: number) => Math.round(n * 100) / 100;
const rad = (deg: number) => (deg * Math.PI) / 180;

/** A login's small variation: where the colours start, how the fans lean. */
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

/**
 * One corner's fan, in quadrant (sx, sy): petals rooted inside the face
 * on the diagonal (hidden there by the clip), each reaching out to, not
 * past, the square.
 */
function fan(
	sx: number,
	sy: number,
	r: number,
	edge: number,
	simple: boolean,
	[side, middle]: [Paint, Paint],
	lean: number,
): Petal[] {
	const diag = Math.atan2(sy, sx) * (180 / Math.PI);
	const root = { x: sx * r * 0.62, y: sy * r * 0.62 };
	const turns = simple ? [-24, 24] : [-34, 0, 34];
	return turns.map((t) => {
		const dir = rad(diag + t + lean);
		const dx = Math.cos(dir);
		const dy = Math.sin(dir);
		// How far from the root along `dir` until a square edge.
		const toX = dx === 0 ? Infinity : (Math.sign(dx) * edge - root.x) / dx;
		const toY = dy === 0 ? Infinity : (Math.sign(dy) * edge - root.y) / dy;
		const reach = Math.min(toX, toY);
		const width = (t === 0 ? 0.15 : 0.12) * r;
		// Shortened until the whole petal, not just its axis, is inside the
		// square: its round end and sides bulge past the axis's tip.
		let len = reach;
		for (let i = 0; i < 40; i++) {
			const cx = root.x + (dx * len) / 2;
			const cy = root.y + (dy * len) / 2;
			const hx = Math.hypot((dx * len) / 2, dy * width);
			const hy = Math.hypot((dy * len) / 2, dx * width);
			if (Math.abs(cx) + hx <= edge && Math.abs(cy) + hy <= edge) break;
			len *= 0.97;
		}
		return {
			x: round(root.x + (dx * len) / 2),
			y: round(root.y + (dy * len) / 2),
			rx: round(width),
			ry: round(len / 2),
			angle: round(diag + t + lean + 90),
			paint: t === 0 ? middle : side,
			middle: t === 0,
		};
	});
}

const shapes = new Map<string, HaloShape>();

/**
 * The petals for an avatar `size` px wide. `seed` (haloSeed of the
 * login) turns where the colours start and leans the fans a little, so
 * people differ slightly and each always looks the same.
 */
export function haloShape(
	size: number,
	fit: HaloFit = {},
	seed = 0,
): HaloShape {
	const simple = fit.simple ?? size <= 16;
	const id = `${size}:${simple}:${seed}`;
	const cached = shapes.get(id);
	if (cached) return cached;
	const r = size / 2;
	// Inside the square by a hair (antialiasing included).
	const edge = round(r - 0.25);
	const lean = ((seed >> 2) % 3) * 4 - 4;
	const petals = CORNERS.flatMap(([sx, sy], i) =>
		fan(
			sx,
			sy,
			r,
			edge,
			simple,
			RING[(i + seed) % RING.length] as [Paint, Paint],
			lean,
		),
	);
	const shape = { petals, face: round(r + 0.3), edge };
	shapes.set(id, shape);
	return shape;
}

/**
 * A person's colour: their tint's edge (index.css `person-N-edge`),
 * lifted toward ink, since the edge itself is too dark on the canvas.
 */
export function personDot(tint: number): string {
	return `color-mix(in oklab, var(--color-person-${tint + 1}-edge) 55%, var(--color-ink))`;
}

const PAINT: Record<Paint, string> = {
	violet: "fill-violet",
	orange: "fill-orange",
	yellow: "fill-yellow",
	magenta: "fill-magenta",
};

/**
 * The petals. A corner's middle petal takes the person's colour (`tint`,
 * their slot in the thread palette, people.tsx) where the UI gives them
 * one; the rest are brand colours, all opaque. The SVG is the avatar's
 * own box; its petals are clipped to outside the face (`data-clip` is
 * the clip's face radius, for tests).
 */
export function AvatarHalo(props: {
	size: number;
	tint?: number;
	seed?: number;
	fit?: HaloFit;
}) {
	const clip = useId();
	const { petals, face, edge } = haloShape(props.size, props.fit, props.seed);
	const c = props.size / 2;
	const lead = props.tint === undefined ? undefined : personDot(props.tint);
	// The square with the face cut out: petals show only in between.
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
				{petals.map((m) => {
					const own = m.middle && lead;
					return (
						<ellipse
							key={`${m.x},${m.y}`}
							cx={m.x}
							cy={m.y}
							rx={m.rx}
							ry={m.ry}
							transform={`rotate(${m.angle} ${m.x} ${m.y})`}
							data-mark="petal"
							data-paint={own ? "lead" : m.paint}
							style={own ? { fill: lead } : undefined}
							className={own ? undefined : PAINT[m.paint]}
						/>
					);
				})}
			</g>
		</svg>
	);
}

/**
 * An avatar as a small flower: a box of the avatar's own size (so
 * nothing around it moves), the petals drawn in that box's corners.
 */
export function Haloed(props: {
	size: number;
	tint?: number;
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
			<AvatarHalo
				size={props.size}
				tint={props.tint}
				seed={props.seed}
				fit={props.fit}
			/>
		</span>
	);
}
