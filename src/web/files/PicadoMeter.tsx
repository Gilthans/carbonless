import {
	type Ref,
	useCallback,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { Counts } from "../../shared/types";
import { meterWidths } from "./meterWidths";
import { ownMarkRecent } from "./ownMark";

export type FlagKind = "reviewed" | "todo" | "crossed-off";

/**
 * A meter's flags, in px: `w` wide and `gap` apart, `h` tall from the string
 * to the hem's points; the body starts at `top` and its zigzag (`teeth`
 * points) takes the last `hem`. `max` flags at most, spread along the string
 * (a file's meter: a few large slices, not many specks); `fallback` before
 * the meter is measured. `holes`: the two punched holes beside the diamond
 * (the page's meter only: they turn to specks smaller).
 */
type Geometry = {
	w: number;
	gap: number;
	h: number;
	top: number;
	hem: number;
	teeth: number;
	max: number;
	fallback: number;
	holes: boolean;
	sag: number;
	string: number;
};

/** The page's meter (Files changed's bar). */
const PAGE: Geometry = {
	w: 13,
	gap: 3,
	h: 20,
	top: 3,
	hem: 4,
	teeth: 4,
	max: Number.POSITIVE_INFINITY,
	fallback: 24,
	holes: true,
	sag: 2.5,
	string: 1.4,
};

/** A file's meter (its header and its tree row): fewer, simpler flags. */
const SMALL: Geometry = {
	w: 9,
	gap: 3,
	h: 12,
	top: 2,
	hem: 3,
	teeth: 2,
	max: 8,
	fallback: 6,
	holes: false,
	sag: 1,
	string: 1,
};

const FLAG_W = PAGE.w;
/** The fewest flags: room for one of each kind. */
const MIN_FLAGS = 3;

/**
 * How wide a flag is drawn, as a share of `FLAG_W`, at `pitch` px per flag:
 * whole while it fits with a gap, narrower in a cramped meter (fewer than
 * `MIN_FLAGS` would fit) so flags never overlap or leave the meter.
 */
export function flagScale(pitch: number, w = FLAG_W): number {
	return Math.min(1, Math.max(0, pitch - 1) / w);
}

/** How many flags fit in `width` px (at most `g.max`). */
export function flagCount(width: number, g: Geometry = PAGE): number {
	if (!(width > 0)) return g.fallback;
	return Math.max(
		MIN_FLAGS,
		Math.min(g.max, Math.floor((width + g.gap) / (g.w + g.gap))),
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

/** One cut-paper flag at 0: straight top, sides, a zigzag hem. */
function flagPath(g: Geometry): string {
	let p = `M0 ${g.top}H${g.w}V${g.h - g.hem}`;
	for (let j = g.teeth; j >= 0; j--) {
		p += `L${(g.w * j) / g.teeth} ${j % 2 ? g.h : g.h - g.hem}`;
	}
	return `${p}Z`;
}

/** The cut diamond, centred on the flag's body. */
function diamondPath(g: Geometry): string {
	const cy = (g.top + g.h - g.hem) / 2 + 0.5;
	const dy = (g.h - g.hem - g.top) * 0.18;
	const dx = g.w * 0.15;
	return `M${g.w / 2} ${cy - dy}l${dx} ${dy}-${dx} ${dy}-${dx}-${dy}z`;
}

const FILL: Record<FlagKind, string> = {
	reviewed: "var(--color-ok-fill)",
	todo: "var(--color-overlay)",
	"crossed-off": "", // the hatch pattern
};

/** Time between two flags filling, at most, in ms. */
export const STAGGER_STEP = 50;
/** The longest a fill's stagger takes, however many flags fill, in ms. */
export const STAGGER_CAP = 600;

/**
 * When each newly filled flag fills, in ms after the mark: the first at
 * once, then one every `STAGGER_STEP`, faster for a big jump so the last
 * starts by `STAGGER_CAP`.
 */
export function staggerDelays(count: number): number[] {
	if (count <= 0) return [];
	const step =
		count > 1 ? Math.min(STAGGER_STEP, STAGGER_CAP / (count - 1)) : 0;
	return Array.from({ length: count }, (_, j) => Math.round(j * step));
}

/**
 * What to draw on the way from `from` to `to` when the fill staggers: every
 * flag that becomes filled (reviewed or crossed off) waits, left to right;
 * everything else (a flag going back to do, unmarking) changes at once.
 * Returns the row to draw now and the flags still to fill, in order.
 */
export function staggerPlan(
	from: FlagKind[],
	to: FlagKind[],
): { now: FlagKind[]; rising: number[] } {
	if (from.length !== to.length) return { now: to, rising: [] };
	const rising: number[] = [];
	const now = to.map((kind, i) => {
		if (kind !== "todo" && from[i] !== kind) {
			rising.push(i);
			return from[i] as FlagKind;
		}
		return kind;
	});
	return { now, rising };
}

const reducedMotion = () =>
	typeof window !== "undefined" &&
	!!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * The row of flags as drawn: `target` itself, except right after the
 * reviewer's own mark (ownMark.ts), when the newly filled flags fill one by
 * one (`staggerDelays`). On load, a poll or another person's marks, and
 * under reduced motion, the row just shows the state. Visual only: the
 * progressbar's value is `target`'s at once.
 */
function useStaggered(target: FlagKind[]): {
	drawn: FlagKind[];
	popping: ReadonlySet<number>;
} {
	const key = target.join(",");
	const [state, setState] = useState<{
		drawn: FlagKind[];
		popping: ReadonlySet<number>;
	}>({ drawn: target, popping: new Set() });
	const drawnRef = useRef(state.drawn);
	drawnRef.current = state.drawn;
	const shownKey = useRef<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` is `target`.
	useLayoutEffect(() => {
		const first = shownKey.current === null;
		shownKey.current = key;
		const plan = staggerPlan(drawnRef.current, target);
		if (
			first ||
			plan.rising.length === 0 ||
			!ownMarkRecent() ||
			reducedMotion()
		) {
			setState({ drawn: target, popping: new Set() });
			return;
		}
		const [head, ...rest] = plan.rising;
		const fill = (row: FlagKind[], i: number) => {
			const next = row.slice();
			next[i] = target[i] as FlagKind;
			return next;
		};
		const popping = new Set<number>([head as number]);
		setState({ drawn: fill(plan.now, head as number), popping });
		const delays = staggerDelays(plan.rising.length).slice(1);
		const timers = rest.map((i, j) =>
			window.setTimeout(() => {
				setState((s) => ({
					drawn: fill(s.drawn, i),
					popping: new Set(s.popping).add(i),
				}));
			}, delays[j]),
		);
		return () => {
			for (const t of timers) window.clearTimeout(t);
		};
	}, [key]);
	// A render before the effect has run on a new target draws the target
	// (no flash of the old row on load).
	return shownKey.current === null
		? { drawn: target, popping: state.popping }
		: state;
}

/**
 * Progress as papel picado: a row of cut-paper flags on a brand-gradient
 * string. The flags keep the meter's meaning (green reviewed, grey to do,
 * violet hatch crossed off); the brand colours are only on the string.
 * Decorative: the progressbar around it carries the values. `size`: the
 * page's meter, or a file's (header, tree row): fewer, simpler flags.
 */
export function PicadoMeter({
	ref: outerRef,
	counts,
	incomplete = false,
	size = "page",
	className = "",
}: {
	ref?: Ref<HTMLSpanElement>;
	counts: Counts;
	incomplete?: boolean;
	size?: "page" | "file";
	className?: string;
}) {
	const g = size === "page" ? PAGE : SMALL;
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
	const n = flagCount(width, g);
	const open = incomplete || counts.reviewed + counts.crossedOff < counts.total;
	const target = picadoFlags(meterWidths(counts, incomplete), n, open);
	const { drawn, popping } = useStaggered(target);
	const span = width > 0 ? width : n * (g.w + g.gap) - g.gap;
	const pitch = span / n;
	const scale = flagScale(pitch, g.w);
	const brand = ["magenta", "orange", "yellow", "teal", "violet"];
	const cut = { fill: "var(--color-canvas)" };
	const setRef = useCallback(
		(el: HTMLSpanElement | null) => {
			ref.current = el;
			if (typeof outerRef === "function") outerRef(el);
			else if (outerRef) outerRef.current = el;
		},
		[outerRef],
	);
	return (
		<span
			ref={setRef}
			aria-hidden
			data-part="picado"
			data-size={size}
			className={`pointer-events-none relative block overflow-hidden ${className}`}
			style={{ height: g.h }}
		>
			<svg
				className="absolute inset-0 overflow-hidden"
				width="100%"
				height={g.h}
				viewBox={`0 0 ${span} ${g.h}`}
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
					d={`M0 ${g.top - 0.5}Q${span / 2} ${g.top - 0.5 + g.sag} ${span} ${g.top - 0.5}`}
					stroke={`url(#${id}-string)`}
					strokeWidth={g.string}
					fill="none"
				/>
				{drawn.map((kind, i) => {
					const x = i * pitch + (pitch - g.w * scale) / 2;
					return (
						<g
							// Flags are positional: index is their identity.
							// biome-ignore lint/suspicious/noArrayIndexKey: see above.
							key={i}
							data-flag={kind}
							transform={`translate(${x} 0) scale(${scale} 1)`}
						>
							<g className={popping.has(i) ? "picado-pop" : undefined}>
								<path
									d={flagPath(g)}
									style={{
										fill:
											kind === "crossed-off" ? `url(#${id}-hatch)` : FILL[kind],
										stroke: kind === "todo" ? "var(--color-edge)" : "none",
									}}
									strokeWidth={size === "page" ? 0.8 : 0.6}
								/>
								{/* The cuts: a diamond (and holes), in the page's colour. */}
								<path d={diamondPath(g)} style={cut} opacity=".85" />
								{g.holes && (
									<>
										<circle cx={3.2} cy="6" r=".9" style={cut} opacity=".8" />
										<circle
											cx={g.w - 3.2}
											cy="6"
											r=".9"
											style={cut}
											opacity=".8"
										/>
									</>
								)}
							</g>
						</g>
					);
				})}
			</svg>
		</span>
	);
}
