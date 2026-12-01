import { useMemo } from "react";
import { makeSplash, splashSeed } from "./splashShapes";

/**
 * A paint splash from the left edge of its positioned parent (splashShapes.ts),
 * seeded by `seed` so the same key always shows the same splash. Decoration
 * only: aria-hidden, no pointer events, behind the parent's content (the
 * parent isolates a stacking context). The parent puts what must read on a
 * `splash-backing` so the paint shows around the text, not under it.
 */
export function Splash({
	seed,
	className = "",
}: {
	seed: string;
	/** Placement and size in the parent (e.g. `inset-y-0 left-0 w-2/5`). */
	className?: string;
}) {
	const splash = useMemo(() => makeSplash(splashSeed(seed)), [seed]);
	return (
		<div
			aria-hidden
			data-testid="splash"
			data-colors={splash.colors.join(" ")}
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
				{splash.shapes.map((s, i) => {
					const paint = `var(--color-${s.color})`;
					if (s.kind === "stroke")
						return (
							<path
								// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing, never reordered.
								key={i}
								d={s.d}
								fill="none"
								strokeWidth={s.width.toFixed(1)}
								strokeLinecap="round"
								style={{ stroke: paint }}
							/>
						);
					if (s.kind === "blob")
						// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing, never reordered.
						return <path key={i} d={s.d} style={{ fill: paint }} />;
					return (
						<circle
							// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing, never reordered.
							key={i}
							cx={s.cx.toFixed(1)}
							cy={s.cy.toFixed(1)}
							r={s.r.toFixed(1)}
							style={{ fill: paint }}
						/>
					);
				})}
			</svg>
		</div>
	);
}
