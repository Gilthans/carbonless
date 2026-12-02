import {
	type CSSProperties,
	useLayoutEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import {
	type BrandColor,
	BURST_MS,
	type Burst,
	burstsNow,
	type Particle,
	type Place,
	particlesOf,
	placeOf,
	subscribeBursts,
} from "./petalBurst";

/** Literal classes (Tailwind sees them): brand colours, decoration only. */
const FILL: Record<BrandColor, string> = {
	magenta: "fill-magenta",
	orange: "fill-orange",
	yellow: "fill-yellow",
	teal: "fill-teal",
	violet: "fill-violet",
};
const STROKE: Record<BrandColor, string> = {
	magenta: "stroke-magenta",
	orange: "stroke-orange",
	yellow: "stroke-yellow",
	teal: "stroke-teal",
	violet: "stroke-violet",
};

/** The animations last as long as the burst shows (one source: BURST_MS). */
const DURATION: CSSProperties = { animationDuration: `${BURST_MS}ms` };

/** Half the layer's box: room for the furthest shape. */
const HALF_W = 220;
const HALF_H = 140;

function Shape({ p }: { p: Particle }) {
	const { x, y } = p;
	if (p.kind === "petal") {
		return (
			<ellipse
				cx={x}
				cy={y}
				rx={7}
				ry={3.4}
				transform={`rotate(${p.angle.toFixed(1)} ${x} ${y})`}
				className={FILL[p.color]}
			/>
		);
	}
	if (p.kind === "dot") {
		return <circle cx={x} cy={y} r={p.r} className={FILL[p.color]} />;
	}
	return (
		<path
			d={`M${x} ${y - 6}l1.8 4.2 4.2 1.8-4.2 1.8-1.8 4.2-1.8-4.2-4.2-1.8 4.2-1.8z`}
			className={FILL[p.color]}
		/>
	);
}

function OneBurst({ b }: { b: Burst }) {
	// Pressed, then the press's own re-render lands in the same commit
	// (a cleared reply box shrinks): measured after it, before paint.
	const [at, setAt] = useState<Place>(b);
	useLayoutEffect(() => {
		const now = placeOf(b.el);
		if (now) setAt(now);
	}, [b.el]);
	const parts = useMemo(
		() => particlesOf(b.seed, b.width, b.height),
		[b.seed, b.width, b.height],
	);
	return (
		<div
			data-testid="petal-burst"
			aria-hidden
			className="pointer-events-none fixed z-[1000] motion-reduce:hidden"
			style={{
				left: at.x - HALF_W,
				top: at.y - HALF_H,
				width: HALF_W * 2,
				height: HALF_H * 2,
			}}
		>
			<svg
				aria-hidden
				focusable="false"
				width={HALF_W * 2}
				height={HALF_H * 2}
				viewBox={`${-HALF_W} ${-HALF_H} ${HALF_W * 2} ${HALF_H * 2}`}
				className="overflow-visible"
			>
				{parts.map((p, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: a burst's shapes never change.
					<g key={i}>
						<path
							d={`M${p.sx.toFixed(1)} ${p.sy.toFixed(1)}L${(p.x - Math.cos((p.angle * Math.PI) / 180) * 10).toFixed(1)} ${(p.y - Math.sin((p.angle * Math.PI) / 180) * 6).toFixed(1)}`}
							strokeWidth={1.2}
							strokeLinecap="round"
							className={`petal-streak fill-none ${STROKE[p.color]}`}
							style={DURATION}
						/>
						<g
							className="petal-fly"
							style={
								{
									...DURATION,
									"--dx": `${(-p.x * 0.85).toFixed(1)}px`,
									"--dy": `${(-p.y * 0.85).toFixed(1)}px`,
								} as CSSProperties
							}
						>
							<Shape p={p} />
						</g>
					</g>
				))}
			</svg>
		</div>
	);
}

/**
 * The page's petal bursts (petalBurst.ts): a fixed layer over everything,
 * aria-hidden, never taking a click, gone with each burst's BURST_MS.
 */
export function PetalBursts() {
	const bursts = useSyncExternalStore(subscribeBursts, burstsNow, burstsNow);
	return (
		<>
			{bursts.map((b) => (
				<OneBurst key={b.id} b={b} />
			))}
		</>
	);
}
