import { type ReactNode, useId } from "react";

/**
 * Flair (CAR-407): a small filigree flourish in each corner of an avatar's
 * square, in the gap between the round avatar and its square box, drawn
 * in the language of the section labels' filigree (`Filigree.tsx`): a
 * round-capped stroke running from violet to magenta, end curls and a dot.
 * Each corner's flourish hugs the face's rim with a short curve whose ends
 * curl out toward the corner, and a dot sits out in the corner on the
 * diagonal. At 16px and under the curls go (there is no room for them to
 * read): the curve and the dot remain. The flourishes are clipped to
 * outside the face, so none ever covers it, and fitted so that none leaves
 * the square: nothing moves, nothing overflows. Decoration only: it never
 * stands for a state and takes no clicks.
 *
 * The owner, 2026-12-07: "Maybe instead of petals, let's try adding a
 * flourish like the filigree on the corner spaces?"
 */

/** Where the flourishes sit, beyond the avatar's size. */
export interface HaloFit {
	/**
	 * A ring this many px wide round the avatar (the viewer's accent "you"
	 * ring): the flourishes sit outside it, in the corners of a square
	 * round it, past the avatar's own box (ink only, no layout).
	 */
	ring?: number;
}

/** A point in an avatar's SVG (its centre at the origin, y down). */
interface Point {
	x: number;
	y: number;
}

/** One corner's flourish. */
interface Corner {
	/** The curve along the rim and its end curls: an SVG path. */
	curl: string;
	/** The dot out in the corner. */
	dot: Point & { r: number };
	/** Where the stroke's gradient runs from (the rim) and to (the corner). */
	from: Point;
	to: Point;
}

interface HaloShape {
	corners: Corner[];
	/** The stroke's width. */
	width: number;
	/** Whether the curve has its end curls (larger than 16px). */
	curls: boolean;
	/** The face's radius (with any ring): the flourishes show only outside it. */
	face: number;
	/** The square's half side the flourishes stay inside. */
	edge: number;
	/** Every point the drawing passes through, sampled: for tests. */
	samples: Point[];
}

const round = (n: number) => Math.round(n * 100) / 100;

/** A login's small variation (reserved: the flourishes are the same for all). */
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

/** Points along a cubic or quadratic Bézier, for fitting. */
function sample(points: Point[], n = 16): Point[] {
	const out: Point[] = [];
	for (let i = 0; i <= n; i++) {
		const t = i / n;
		if (points.length === 4) {
			const [a, b, c, d] = points as [Point, Point, Point, Point];
			const u = 1 - t;
			out.push({
				x:
					u ** 3 * a.x +
					3 * u * u * t * b.x +
					3 * u * t * t * c.x +
					t ** 3 * d.x,
				y:
					u ** 3 * a.y +
					3 * u * u * t * b.y +
					3 * u * t * t * c.y +
					t ** 3 * d.y,
			});
		} else {
			const [a, b, c] = points as [Point, Point, Point];
			const u = 1 - t;
			out.push({
				x: u * u * a.x + 2 * u * t * b.x + t * t * c.x,
				y: u * u * a.y + 2 * u * t * b.y + t * t * c.y,
			});
		}
	}
	return out;
}

/**
 * One corner's flourish in its own frame: `t` out along the diagonal from
 * the centre, `v` across it. The curve runs along the rim at `rim` from
 * −spread to +spread degrees; its ends curl out by `hook` toward the
 * corner; the dot sits on the diagonal at `dotAt`, radius `dotR`.
 */
function corner(
	sx: number,
	sy: number,
	rim: number,
	spread: number,
	hook: number,
	dotAt: number,
	dotR: number,
): { corner: Corner; samples: Point[] } {
	// The frame's axes in the SVG: out along the diagonal, and across it.
	const u = { x: sx * Math.SQRT1_2, y: sy * Math.SQRT1_2 };
	const p = { x: -u.y, y: u.x };
	const at = (t: number, v: number): Point => ({
		x: t * u.x + v * p.x,
		y: t * u.y + v * p.y,
	});
	const phi = (spread * Math.PI) / 180;
	// The rim curve, a cubic close to the circle's arc.
	const k = (4 / 3) * Math.tan(phi / 2);
	const ta = rim * Math.cos(phi);
	const va = rim * Math.sin(phi);
	const a = at(ta, -va);
	const c1 = at(ta + k * rim * Math.sin(phi), -va + k * rim * Math.cos(phi));
	const c2 = at(ta + k * rim * Math.sin(phi), va - k * rim * Math.cos(phi));
	const b = at(ta, va);
	const parts: Point[][] = [[a, c1, c2, b]];
	let d = `M${round(a.x)} ${round(a.y)}C${round(c1.x)} ${round(c1.y)} ${round(c2.x)} ${round(c2.y)} ${round(b.x)} ${round(b.y)}`;
	if (hook > 0) {
		// Each end curls out toward the corner and back in toward the
		// diagonal, like the filigree's end curls.
		for (const side of [1, -1]) {
			const start = at(ta, side * va);
			const ctrl = at(ta + hook * 1.1, side * (va + hook * 0.15));
			const end = at(ta + hook * 1.25, side * (va - hook * 0.55));
			parts.push([start, ctrl, end]);
			d += `M${round(start.x)} ${round(start.y)}Q${round(ctrl.x)} ${round(ctrl.y)} ${round(end.x)} ${round(end.y)}`;
		}
	}
	const dot = { ...at(dotAt, 0), r: round(dotR) };
	const samples = parts.flatMap((pts) => sample(pts));
	// The dot's rim, in eight directions.
	for (let i = 0; i < 8; i++) {
		const ang = (i / 8) * Math.PI * 2;
		samples.push({
			x: dot.x + Math.cos(ang) * dotR,
			y: dot.y + Math.sin(ang) * dotR,
		});
	}
	return {
		corner: {
			curl: d,
			dot: { x: round(dot.x), y: round(dot.y), r: dot.r },
			from: at(rim, 0),
			to: at(dotAt + dotR, 0),
		},
		samples,
	};
}

const shapes = new Map<string, HaloShape>();

/**
 * The flourishes for an avatar `size` px wide: the largest that fit the
 * gap between the face (and any ring) and the square, every point of the
 * stroke at least half its width inside both.
 */
export function haloShape(size: number, fit: HaloFit = {}): HaloShape {
	const ring = fit.ring ?? 0;
	const id = `${size}:${ring}`;
	const cached = shapes.get(id);
	if (cached) return cached;
	const r = size / 2;
	// As thick as the section labels' filigree at their size (1.3 on an
	// 18-high grid shown 12px high: about 0.9px), scaled a little with the
	// avatar.
	const width = round(Math.max(0.75, Math.min(1.4, size * 0.045)));
	const face = ring ? r + ring + 0.3 : r;
	const edge = ring ? face + 0.4 : r - 0.2;
	const curls = size > 16;
	// The curve's centre line, just outside the face (and its half-width).
	const rim = face + width / 2 + 0.2;
	// The corner's depth along the diagonal, from the curve to the corner.
	const deep = edge * Math.SQRT2 - rim;
	const ok = (pts: Point[], dot: { r: number }) =>
		pts.every(
			(q) =>
				Math.abs(q.x) + width / 2 <= edge + 0.001 &&
				Math.abs(q.y) + width / 2 <= edge + 0.001 &&
				Math.hypot(q.x, q.y) - width / 2 >= face - 0.001,
		) && dot.r > 0;
	// Start generous and shrink until the drawing fits.
	let spread = 30;
	let hook = curls ? deep * 0.32 : 0;
	let dotR = Math.max(width * 0.85, deep * 0.16);
	let dotAt = rim + deep * 0.62;
	let built = corner(1, -1, rim, spread, hook, dotAt, dotR);
	for (let i = 0; i < 80 && !ok(built.samples, built.corner.dot); i++) {
		spread *= 0.96;
		hook *= 0.97;
		dotR = Math.max(width * 0.6, dotR * 0.98);
		dotAt = rim + (dotAt - rim) * 0.99;
		built = corner(1, -1, rim, spread, hook, dotAt, dotR);
	}
	const corners: Corner[] = [];
	const samples: Point[] = [];
	for (const [sx, sy] of CORNERS) {
		const one = corner(sx, sy, rim, spread, hook, dotAt, dotR);
		corners.push(one.corner);
		samples.push(...one.samples);
	}
	const shape = {
		corners,
		width,
		curls,
		face: round(face),
		edge: round(edge),
		samples,
	};
	shapes.set(id, shape);
	return shape;
}

/**
 * The four corner flourishes. The SVG is the avatar's own box; the
 * flourishes are clipped to outside the face (`data-clip` is the clip's
 * face radius, for tests). Round a ring they reach past the box: ink only.
 */
export function AvatarHalo(props: {
	size: number;
	seed?: number;
	fit?: HaloFit;
}) {
	// useId's characters aren't all safe inside url(#…).
	const id = `corner-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const { corners, width, face, edge } = haloShape(props.size, props.fit);
	const c = props.size / 2;
	const ring = (props.fit?.ring ?? 0) > 0;
	// The square (round any ring) with the face cut out.
	const room = `M${-edge} ${-edge}H${edge}V${edge}H${-edge}Z M${face} 0A${face} ${face} 0 1 0 ${-face} 0A${face} ${face} 0 1 0 ${face} 0Z`;
	return (
		<svg
			aria-hidden
			focusable="false"
			data-testid="avatar-halo"
			width={props.size}
			height={props.size}
			viewBox={`${-c} ${-c} ${props.size} ${props.size}`}
			overflow={ring ? "visible" : undefined}
			fill="none"
			className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
		>
			<defs>
				<clipPath id={`${id}-clip`}>
					<path d={room} clipRule="evenodd" />
				</clipPath>
				{corners.map((k, i) => (
					<linearGradient
						key={`${k.from.x},${k.from.y}`}
						id={`${id}-${i}`}
						gradientUnits="userSpaceOnUse"
						x1={k.from.x}
						y1={k.from.y}
						x2={k.to.x}
						y2={k.to.y}
					>
						<stop offset="0" style={{ stopColor: "var(--color-violet)" }} />
						<stop offset="1" style={{ stopColor: "var(--color-magenta)" }} />
					</linearGradient>
				))}
			</defs>
			<g clipPath={`url(#${id}-clip)`} data-clip={face}>
				{corners.map((k, i) => (
					<g key={`${k.dot.x},${k.dot.y}`} data-mark="flourish">
						<path
							d={k.curl}
							stroke={`url(#${id}-${i})`}
							strokeWidth={width}
							strokeLinecap="round"
							data-part="curl"
						/>
						<circle
							cx={k.dot.x}
							cy={k.dot.y}
							r={k.dot.r}
							fill={`url(#${id}-${i})`}
							data-part="dot"
						/>
					</g>
				))}
			</g>
		</svg>
	);
}

/**
 * An avatar with a flourish in each corner: a box of the avatar's own
 * size (so nothing around it moves), the flourishes drawn in that box's
 * corners.
 */
export function Haloed(props: {
	size: number;
	/** haloSeed of the person's login (reserved). */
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
