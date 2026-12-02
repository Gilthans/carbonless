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
 * Memoised (its props are a key and a class), and the drawing is cached per
 * key: a page of 500 file headers never redraws or re-diffs them.
 */
export const Splash = memo(function Splash({
	seed,
	className = "",
	band = "inset-y-0 right-0 left-0",
}: {
	seed: string;
	/** Placement and size in the parent (e.g. `inset-y-0 left-0 w-2/5`). */
	className?: string;
	/** The band's placement: the whole parent, by default. */
	band?: string;
}) {
	const splash = splashForPath(seed);
	return (
		<>
			<div
				aria-hidden
				data-testid="splash"
				className={`pointer-events-none absolute -z-10 overflow-hidden opacity-[.42] mix-blend-screen select-none [mask-image:linear-gradient(90deg,black_45%,transparent)] ${className}`}
			>
				<svg
					viewBox={`0 0 ${splash.width} ${splash.height}`}
					preserveAspectRatio="none"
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
											strokeWidth={s.width}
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
			<div
				aria-hidden
				data-testid="splash-band"
				className={`splash-band pointer-events-none absolute -z-[5] rounded-[inherit] ${band}`}
			/>
		</>
	);
});
