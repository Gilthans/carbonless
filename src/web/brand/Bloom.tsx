import {
	type CSSProperties,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import {
	bloomDelay,
	FILE_BLOOM_MS,
	type Flying,
	FRESH_WATCH,
	lastOwnMark,
	marigoldPetals,
	miniPetals,
	REVIEW_BLOOM_MS,
	reducedMotion,
	scatterPetals,
	seedOf,
	watchFinish,
} from "./bloomRules";

/**
 * Calls `onBloom` each time `done` turns true because of this tab's own
 * mark (in `path`, or anywhere without one): never on the first look (a
 * load), a poll or another tab's marks (bloomRules.ts, watchFinish), nor
 * when `view` switches (the since view, Ignore whitespace).
 */
function useOwnFinish(
	done: boolean,
	path: string | undefined,
	view: string | undefined,
	onBloom: () => void,
) {
	const watch = useRef(FRESH_WATCH);
	const bloom = useRef(onBloom);
	bloom.current = onBloom;
	useEffect(() => {
		const next = watchFinish(
			watch.current,
			done,
			lastOwnMark(path),
			performance.now(),
			view,
		);
		watch.current = next.watch;
		if (next.bloom) bloom.current();
	}, [done, path, view]);
}

/** The heart of a marigold anchor: where its bloom opens, in the viewport. */
type Center = (rect: DOMRect) => { x: number; y: number };

const middle: Center = (r) => ({
	x: r.left + r.width / 2,
	y: r.top + r.height / 2,
});

/**
 * One bloom at a time on an anchor: where and when it plays (its delay),
 * cleared once it has run. The overlay follows the anchor while it runs (a
 * finished file closes and the page may move on under it).
 */
function useBloomRun(
	anchor: RefObject<HTMLElement | null>,
	ms: number,
	center: Center,
	staggered: boolean,
) {
	const [run, setRun] = useState<{
		id: number;
		x: number;
		y: number;
		delay: number;
	} | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const start = () => {
		if (reducedMotion()) return;
		const el = anchor.current;
		if (!el) return;
		const { x, y } = center(el.getBoundingClientRect());
		const delay = staggered ? bloomDelay() : 0;
		clearTimeout(timer.current);
		setRun((r) => ({ id: (r?.id ?? 0) + 1, x, y, delay }));
		timer.current = setTimeout(() => setRun(null), delay + ms);
	};
	return { run, start };
}

/** Keeps a fixed overlay over its anchor, frame by frame, while it shows. */
function useFollow(
	box: RefObject<HTMLElement | null>,
	anchor: RefObject<HTMLElement | null>,
	center: Center,
	active: boolean,
) {
	useEffect(() => {
		if (!active) return;
		let frame = 0;
		const step = () => {
			const el = anchor.current;
			const b = box.current;
			if (el?.isConnected && b) {
				const { x, y } = center(el.getBoundingClientRect());
				b.style.left = `${x}px`;
				b.style.top = `${y}px`;
			}
			frame = requestAnimationFrame(step);
		};
		frame = requestAnimationFrame(step);
		return () => cancelAnimationFrame(frame);
	}, [active, anchor, box, center]);
}

/** A marigold around (0, 0): its petal rings and heart. */
function Marigold({ r }: { r: number }) {
	return (
		<>
			{marigoldPetals(r).map((p, i) => (
				<ellipse
					// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing.
					key={i}
					cx={p.cx}
					cy={p.cy}
					rx={p.rx}
					ry={p.ry}
					fill={p.fill}
					transform={`rotate(${p.rotate})`}
				/>
			))}
			<circle r={r * 0.2} fill="var(--bloom-heart)" />
		</>
	);
}

/** Loose petals flying from (0, 0) to where each lands, fading. */
function Petals({
	petals,
	timing,
}: {
	petals: Flying[];
	timing: CSSProperties;
}) {
	return petals.map((p, i) => (
		<g
			// biome-ignore lint/suspicious/noArrayIndexKey: a fixed drawing.
			key={i}
			className="bloom-fly"
			style={
				{
					...timing,
					"--dx": `${p.dx}px`,
					"--dy": `${p.dy}px`,
					"--o": p.opacity,
				} as CSSProperties
			}
		>
			<ellipse
				rx={p.rx}
				ry={p.ry}
				fill={p.fill}
				transform={`rotate(${p.rotate})`}
			/>
		</g>
	));
}

/** A soft yellow glow under a bloom. */
function Glow({ r, timing }: { r: number; timing: CSSProperties }) {
	const id = useId();
	return (
		<>
			<defs>
				<radialGradient id={id}>
					<stop offset="0" stopColor="var(--color-yellow)" stopOpacity={0.35} />
					<stop offset="1" stopColor="var(--color-yellow)" stopOpacity={0} />
				</radialGradient>
			</defs>
			<circle
				r={r}
				fill={`url(#${id})`}
				className="bloom-glow"
				style={timing}
			/>
		</>
	);
}

const MINI = 60;

/**
 * The small bloom: when the reviewer's own mark finishes the file (`done`
 * turns true), a small marigold with five loose petals opens over
 * `anchor` (the header's expand toggle) and fades in FILE_BLOOM_MS. Several
 * files finishing at once open one after another (bloomDelay). Decoration
 * only: a fixed overlay that takes no pointer and no layout, skipped with
 * reduced motion.
 */
export function FileBloom({
	done,
	path,
	anchor,
	view,
}: {
	done: boolean;
	path: string;
	anchor: RefObject<HTMLElement | null>;
	/** What the file is seen in: a switch is a first look, never a bloom. */
	view?: string;
}) {
	const { run, start } = useBloomRun(anchor, FILE_BLOOM_MS, middle, true);
	useOwnFinish(done, path, view, start);
	const box = useRef<HTMLDivElement>(null);
	useFollow(box, anchor, middle, run !== null);
	if (!run) return null;
	const timing: CSSProperties = {
		animationDuration: `${FILE_BLOOM_MS}ms`,
		animationDelay: `${run.delay}ms`,
	};
	return createPortal(
		<div
			key={run.id}
			ref={box}
			aria-hidden
			data-testid="file-bloom"
			data-path={path}
			// Over the diff (its sticky gutters and controls go to z-6) and
			// under every bar (a view switch 9, a stuck file header 10, the
			// progress bar 20, the app header 30): as the page moves on, it
			// goes under them like the file's own lines.
			className="bloom pointer-events-none fixed z-[7]"
			style={{ left: run.x, top: run.y, width: 0, height: 0 }}
		>
			<svg
				aria-hidden
				width={MINI * 2}
				height={MINI * 2}
				viewBox={`${-MINI} ${-MINI} ${MINI * 2} ${MINI * 2}`}
				overflow="visible"
				className="absolute"
				style={{ left: -MINI, top: -MINI }}
			>
				<Glow r={40} timing={timing} />
				<Petals petals={miniPetals(seedOf(path))} timing={timing} />
				<g className="bloom-open" style={timing}>
					<Marigold r={15} />
				</g>
			</svg>
		</div>,
		document.body,
	);
}

/** The big bloom opens a little in from the meter's end. */
const meterEnd: Center = (r) => ({
	x: r.right - Math.min(40, r.width / 4),
	y: r.top + r.height / 2,
});

/**
 * The big bloom: when the reviewer's own mark brings the review to 100%
 * (`complete` turns true), a marigold opens at the end of the meter
 * (`anchor`) and petals scatter across the page once, for
 * REVIEW_BLOOM_MS. A fixed overlay over the viewport (clipped to it: no
 * page scroll) that takes no pointer; skipped with reduced motion.
 */
export function ReviewBloom({
	complete,
	anchor,
	view,
}: {
	complete: boolean;
	anchor: RefObject<HTMLElement | null>;
	/** What the review is seen in: a switch is a first look, never a bloom. */
	view?: string;
}) {
	const { run, start } = useBloomRun(anchor, REVIEW_BLOOM_MS, meterEnd, false);
	useOwnFinish(complete, undefined, view, start);
	// The meter may stick to the top as the page moves on under it.
	const box = useRef<HTMLDivElement>(null);
	useFollow(box, anchor, meterEnd, run !== null);
	if (!run) return null;
	const timing: CSSProperties = { animationDuration: `${REVIEW_BLOOM_MS}ms` };
	return createPortal(
		<div
			key={run.id}
			aria-hidden
			data-testid="review-bloom"
			// Over its own bar (the progress bar, 20: the meter is its
			// anchor), under the app header (30) and what sits above it.
			className="bloom pointer-events-none fixed inset-0 z-[25] overflow-hidden"
		>
			<div
				ref={box}
				className="absolute size-0"
				style={{ left: run.x, top: run.y }}
			>
				<svg aria-hidden width={1} height={1} overflow="visible">
					<Glow r={130} timing={timing} />
					<Petals petals={scatterPetals(11)} timing={timing} />
					<g className="bloom-open" style={timing}>
						<Marigold r={46} />
					</g>
				</svg>
			</div>
		</div>,
		document.body,
	);
}
