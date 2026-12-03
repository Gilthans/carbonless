import { memo } from "react";
import { splashForPath } from "./splashShapes";

/**
 * A paint splash from the left edge of its positioned parent (splashShapes.ts),
 * seeded by `seed` so the same key always shows the same splash. Decoration
 * only: aria-hidden, no pointer events, behind the parent's content (the
 * parent isolates a stacking context). Over it, a band of the parent's own
 * colour covers the whole parent (`splash-band`: `--splash-bg` at
 * `--splash-band`), so the paint shows through softened and the text above
 * keeps its contrast.
 *
 * `dried` (a finished file, CAR-389) draws the same splash settled into a
 * green stain, multiplied at full strength: the ok greens darken the green
 * wash into damp pools, so text over them only gains contrast. (A tint
 * would be the wash's own hue at its own lightness: barely there, and a
 * shade lighter for WCAG, which costs the buttons' outlines their 3:1.)
 *
 * Memoised (its props are a key, a flag and a class), and the drawing is
 * cached per key and variant: a page of 500 file headers never redraws or
 * re-diffs them.
 */
/** How far left of 0 the edge blobs reach (centres −10…−2, radius ≤ 15). */
const EDGE = 16;

export const Splash = memo(function Splash({
	seed,
	dried = false,
	className = "",
	band = "inset-y-0 right-0 left-0",
	mirror = false,
	tint = false,
}: {
	seed: string;
	dried?: boolean;
	/** Placement and size in the parent (e.g. `inset-y-0 left-0 w-2/5`). */
	className?: string;
	/**
	 * The band's placement: the whole parent, by default; `false` for none
	 * (a second splash in the same parent, whose band the first one draws).
	 */
	band?: string | false;
	/** Flung in from the right edge instead (drawing and fade flipped). */
	mirror?: boolean;
	/**
	 * Paint as a tint (`mix-blend-color`, full strength): the hue of the
	 * paint at the parent's own lightness, so text over it keeps its
	 * contrast while the paint stays strong (the file headers). Otherwise
	 * screened at 42%: brighter, so it needs a stronger band (the title).
	 */
	tint?: boolean;
}) {
	const splash = splashForPath(seed, dried);
	return (
		<>
			<div
				aria-hidden
				data-testid="splash"
				data-variant={dried ? "dried" : "bright"}
				className={`pointer-events-none absolute -z-10 overflow-hidden select-none [mask-image:linear-gradient(90deg,black_45%,transparent)] ${
					dried
						? "mix-blend-multiply"
						: tint
							? "mix-blend-color"
							: "opacity-[.42] mix-blend-screen"
				} ${mirror ? "-scale-x-100" : ""} ${className}`}
			>
				<svg
					// From just left of the drawing's edge, so the two blobs where
					// the paint hit show whole, not cut in half.
					viewBox={`${-EDGE} 0 ${splash.width} ${splash.height}`}
					// Its own proportions, scaled to fill the box and cropped past
					// it (the fade's side): a narrow phone box shows the dense
					// left end at full size, never a squeezed copy of the whole.
					preserveAspectRatio="xMinYMid slice"
					width="100%"
					height="100%"
					className="block"
					focusable="false"
					aria-hidden="true"
				>
					{/* One group per colour: the paint is set once, not per shape. */}
					{splash.colors.map((color) => (
						<g key={color} style={{ fill: `var(--color-${color})` }}>
							{splash.shapes.map((s, i) => {
								if (s.color !== color) return null;
								if (s.kind === "stroke")
									return (
										<path
											// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing, never reordered.
											key={i}
											d={s.d}
											fill="none"
											// A tint is dark: its flung lines twice as bold to read.
											strokeWidth={tint ? s.width * 2 : s.width}
											strokeLinecap="round"
											style={{ stroke: `var(--color-${color})` }}
										/>
									);
								if (s.kind === "blob")
									// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing, never reordered.
									return <path key={i} d={s.d} />;
								// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing, never reordered.
								return <circle key={i} cx={s.cx} cy={s.cy} r={s.r} />;
							})}
						</g>
					))}
				</svg>
			</div>
			{band !== false && (
				<div
					aria-hidden
					data-testid="splash-band"
					className={`splash-band pointer-events-none absolute -z-[5] rounded-[inherit] ${band}`}
				/>
			)}
		</>
	);
});

/**
 * The review title's splash: paint from the left and from the right (each
 * its own drawing from the review's key), in a frame like a file header's
 * (rounded, bordered, the header's surface inside) that clips the paint,
 * with one band over both across it. Each splash keeps to at most 48% of
 * the frame, so the two never meet; on a phone, where the title wraps to
 * several lines, both keep to one row-high strip across the frame's
 * middle, side by side.
 */
export function TitleSplash({ seed }: { seed: string }) {
	const side =
		"top-1/2 h-12 w-[48%] -translate-y-1/2 sm:inset-y-0 sm:h-auto sm:w-[min(30%,320px)] sm:translate-y-0";
	return (
		<div
			aria-hidden
			data-testid="title-splash-frame"
			className="pointer-events-none absolute -inset-x-2 -inset-y-1 -z-10 overflow-hidden rounded-lg border border-line bg-surface"
		>
			<Splash seed={`${seed}:left`} band={false} className={`left-0 ${side}`} />
			<Splash
				seed={`${seed}:right`}
				mirror
				band="inset-0"
				className={`right-0 ${side}`}
			/>
		</div>
	);
}
