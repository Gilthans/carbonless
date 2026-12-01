import { useId } from "react";

/*
 * A stroke of paint in the brand gradient: tapered ends, a faint highlight
 * along the top and three flecks. Drawn in a 100x12 box stretched to its
 * slot's width (the stroke thins at the ends whatever the width).
 */
const STROKE =
	"M2 6.2C5 4 9 3.6 16 4C30 4.6 44 2.6 60 3.3C74 3.7 86 2.9 96 4.2C98.6 4.6 99.2 6.2 97 7.2C90 8.8 76 7.8 62 8.7C46 9.6 30 8.3 16 9.2C9 9.6 4 9.4 2.5 8.6C1.1 7.9 0.9 6.9 2 6.2Z";
const HIGHLIGHT = "M8 4.7C20 4.3 30 5.1 40 4.5";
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
				strokeWidth={0.6}
				className="stroke-white/25"
			/>
			<circle
				cx={99}
				cy={2.2}
				r={0.9}
				style={{ fill: "var(--color-violet)" }}
			/>
			<circle
				cx={1}
				cy={10.8}
				r={0.8}
				style={{ fill: "var(--color-magenta)" }}
			/>
			<circle cx={97} cy={10.4} r={0.6} style={{ fill: "var(--color-teal)" }} />
		</svg>
	);
}
