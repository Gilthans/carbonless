import { useId } from "react";

/*
 * A stroke of paint in the brand gradient: tapered ends, a faint highlight
 * along the top and three flecks. Drawn in a 100x12 box stretched to its
 * slot's width (the stroke thins at the ends whatever the width). The
 * stroke is about 2.5 units thick, in the box's lower half (the owner,
 * 2026-12-02: "a little too large. Make it half as thick"); the box's top
 * holds only a fleck.
 */
const STROKE =
	"M2 7.6C5 6.5 9 6.3 16 6.5C30 6.8 44 5.8 60 6.15C74 6.35 86 5.95 96 6.6C98.6 6.8 99.2 7.6 97 8.1C90 8.9 76 8.4 62 8.85C46 9.3 30 8.65 16 9.1C9 9.3 4 9.2 2.5 8.8C1.1 8.45 0.9 7.95 2 7.6Z";
const HIGHLIGHT = "M8 6.85C20 6.65 30 7.05 40 6.75";
const STOPS = [
	[0, "var(--color-magenta)"],
	[0.3, "var(--color-orange)"],
	[0.55, "var(--color-yellow)"],
	[0.78, "var(--color-teal)"],
	[1, "var(--color-violet)"],
] as const;

/**
 * The active tab's underline (CAR-408). Decoration only: aria-hidden,
 * never takes a click. Size and place it with `className`.
 */
export function BrushStroke({ className = "" }: { className?: string }) {
	const id = `brush-${useId().replace(/[^\w-]/g, "")}`;
	return (
		<svg
			aria-hidden
			focusable="false"
			data-testid="brush-stroke"
			viewBox="0 0 100 12"
			preserveAspectRatio="none"
			className={`pointer-events-none ${className}`}
		>
			<defs>
				<linearGradient id={id} x1="0" x2="1">
					{STOPS.map(([offset, color]) => (
						<stop key={offset} offset={offset} style={{ stopColor: color }} />
					))}
				</linearGradient>
			</defs>
			<path d={STROKE} fill={`url(#${id})`} />
			<path
				d={HIGHLIGHT}
				fill="none"
				strokeWidth={0.4}
				className="stroke-ink/25"
			/>
			<circle
				cx={99}
				cy={4.9}
				r={0.9}
				style={{ fill: "var(--color-violet)" }}
			/>
			<circle
				cx={1}
				cy={9.9}
				r={0.8}
				style={{ fill: "var(--color-magenta)" }}
			/>
			<circle cx={97} cy={9.7} r={0.6} style={{ fill: "var(--color-teal)" }} />
		</svg>
	);
}
