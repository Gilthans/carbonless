import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Counts } from "../../shared/types";
import { meterWidths } from "./meterWidths";

export type FlagKind = "reviewed" | "todo" | "crossed-off";

/** A flag's width and the space between two, in px. */
const FLAG_W = 13;
const FLAG_GAP = 3;
/** The meter's height: string, flag and its zigzag hem. */
const H = 20;
/** The fewest flags: room for one of each kind. */
const MIN_FLAGS = 3;
/** Before the meter has been measured (or where nothing lays out). */
const DEFAULT_FLAGS = 24;

/**
 * How wide a flag is drawn, as a share of `FLAG_W`, at `pitch` px per flag:
 * whole while it fits with a gap, narrower in a cramped meter (fewer than
 * `MIN_FLAGS` would fit) so flags never overlap or leave the meter.
 */
export function flagScale(pitch: number): number {
	return Math.min(1, Math.max(0, pitch - 1) / FLAG_W);
}

/** How many flags fit in `width` px. */
export function flagCount(width: number): number {
	if (!(width > 0)) return DEFAULT_FLAGS;
	return Math.max(
		MIN_FLAGS,
		Math.floor((width + FLAG_GAP) / (FLAG_W + FLAG_GAP)),
	);
}

/**
 * The meter's parts (`meterWidths`, in percent) as `n` flags: reviewed from
 * the left, crossed off at the right end, to do between. Each flag is a slice
 * of the bar, but coverage never looks more complete than it is:
 * - green rounds to nearest, a half down, and a nonzero reviewed part is
 *   at least one flag (1% never reads as 0);
 * - crossed off rounds to nearest, at least one flag when nonzero;
 * - while anything is left (`open`), at least one flag stays to do, taken
 *   from the larger filled part, so no part above zero loses its last flag;
 * - only with nothing left do the filled parts cover every flag.
 */
export function picadoFlags(
	widths: { reviewed: number; crossed: number },
	n: number,
	open: boolean,
): FlagKind[] {
	const count = Math.max(MIN_FLAGS, Math.floor(n));
	let crossed =
		widths.crossed > 0
			? Math.max(1, Math.round((widths.crossed * count) / 100))
			: 0;
	let reviewed =
		widths.reviewed > 0
			? Math.max(1, Math.ceil((widths.reviewed * count) / 100 - 0.5))
			: 0;
	const room = open ? count - 1 : count;
	while (reviewed + crossed > room) {
		if (reviewed >= crossed && reviewed > 1) reviewed--;
		else if (crossed > 1) crossed--;
		else reviewed--;
	}
	// Nothing left: the filled parts close the line (green takes the
	// rounding, unless nothing was reviewed).
	if (!open && reviewed + crossed > 0 && reviewed + crossed < count) {
		if (reviewed > 0) reviewed = count - crossed;
		else crossed = count;
	}
	const todo = count - reviewed - crossed;
	return [
		...Array<FlagKind>(reviewed).fill("reviewed"),
		...Array<FlagKind>(todo).fill("todo"),
		...Array<FlagKind>(crossed).fill("crossed-off"),
	];
}

/** One cut-paper flag at `x`: straight top, sides, a zigzag hem. */
function flagPath(x: number): string {
	let p = `M${x} 3H${x + FLAG_W}V${H - 4}`;
	const teeth = 4;
	for (let j = teeth; j >= 0; j--) {
		p += `L${x + (FLAG_W * j) / teeth} ${j % 2 ? H : H - 4}`;
	}
	return `${p}Z`;
}

const FILL: Record<FlagKind, string> = {
	reviewed: "var(--color-ok-fill)",
	todo: "var(--color-overlay)",
	"crossed-off": "", // the hatch pattern
};

/**
 * The review's progress as papel picado: a row of small cut-paper flags on a
 * brand-gradient string. The flags keep the meter's meaning (green reviewed,
 * grey to do, violet hatch crossed off); the brand colours are only on the
 * string. Decorative: the progressbar around it carries the values.
 */
export function PicadoMeter({
	counts,
	incomplete = false,
	className = "",
}: {
	counts: Counts;
	incomplete?: boolean;
	className?: string;
}) {
	const ref = useRef<HTMLSpanElement>(null);
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		setWidth(el.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setWidth(entry.contentRect.width);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
	const n = flagCount(width);
	const open = incomplete || counts.reviewed + counts.crossedOff < counts.total;
	const flags = picadoFlags(meterWidths(counts, incomplete), n, open);
	const span = width > 0 ? width : n * (FLAG_W + FLAG_GAP) - FLAG_GAP;
	const pitch = span / n;
	const scale = flagScale(pitch);
	const brand = ["magenta", "orange", "yellow", "teal", "violet"];
	return (
		<span
			ref={ref}
			aria-hidden
			data-part="picado"
			className={`pointer-events-none relative block h-5 overflow-hidden ${className}`}
		>
			<svg
				className="absolute inset-0 overflow-hidden"
				width="100%"
				height={H}
				viewBox={`0 0 ${span} ${H}`}
				preserveAspectRatio="none"
				role="presentation"
			>
				<defs>
					<linearGradient id={`${id}-string`} x1="0" x2="1">
						{brand.map((c, i) => (
							<stop
								key={c}
								offset={i / (brand.length - 1)}
								style={{ stopColor: `var(--color-${c})` }}
							/>
						))}
					</linearGradient>
					<pattern
						id={`${id}-hatch`}
						width="6"
						height="6"
						patternUnits="userSpaceOnUse"
						patternTransform="rotate(45)"
					>
						<rect
							width="3"
							height="6"
							style={{ fill: "var(--color-crossed)" }}
						/>
						<rect
							x="3"
							width="3"
							height="6"
							style={{ fill: "var(--color-crossed-light)" }}
						/>
					</pattern>
				</defs>
				<path
					d={`M0 2.5Q${span / 2} 5 ${span} 2.5`}
					stroke={`url(#${id}-string)`}
					strokeWidth="1.4"
					fill="none"
				/>
				{flags.map((kind, i) => {
					const x = i * pitch + (pitch - FLAG_W * scale) / 2;
					return (
						<g
							// Flags are positional: index is their identity.
							// biome-ignore lint/suspicious/noArrayIndexKey: see above.
							key={i}
							data-flag={kind}
							transform={`translate(${x} 0) scale(${scale} 1)`}
						>
							<path
								d={flagPath(0)}
								style={{
									fill:
										kind === "crossed-off" ? `url(#${id}-hatch)` : FILL[kind],
									stroke: kind === "todo" ? "var(--color-edge)" : "none",
								}}
								strokeWidth=".8"
							/>
							{/* The cuts: a diamond and two holes, in the page's colour. */}
							<path
								d={`M${FLAG_W / 2} 7.5l2 2.5-2 2.5-2-2.5z`}
								style={{ fill: "var(--color-canvas)" }}
								opacity=".85"
							/>
							<circle
								cx={3.2}
								cy="6"
								r=".9"
								style={{ fill: "var(--color-canvas)" }}
								opacity=".8"
							/>
							<circle
								cx={FLAG_W - 3.2}
								cy="6"
								r=".9"
								style={{ fill: "var(--color-canvas)" }}
								opacity=".8"
							/>
						</g>
					);
				})}
			</svg>
		</span>
	);
}
