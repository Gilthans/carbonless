import {
	type CSSProperties,
	Fragment,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { Shown, ShownDimension } from "../../shared/triage";
import { afterPress } from "./afterPress";
import { DimensionDetails } from "./DimensionDetails";
import { DimensionTile } from "./DimensionTile";
import { type FieldEdits, unsavedOf, useFieldEdits } from "./fieldEdits";
import type { Triage } from "./useTriage";

/** Tiles a row: on a phone (a narrow page), and from 42rem of room. */
const NARROW = 3;
const WIDE = 5;
/** The tiles' grid; its place is a container (@2xl), so the docked conversation narrows it too. */
export const TILES = "grid grid-cols-3 gap-2 @2xl:grid-cols-5 @2xl:gap-2.5";
export const SECTION_LABEL =
	"text-xs font-bold tracking-[0.14em] text-label uppercase";
/** A section's card on the Overview. */
export const CARD = "rounded-xl border border-line bg-surface px-4 py-3";

/** Drawn at its place in the order of a row of 3 or of 5 (TILES). */
const PLACE = "order-(--narrow) @2xl:order-(--wide)";
const place = (at: (perRow: number) => number) =>
	({ "--narrow": at(NARROW), "--wide": at(WIDE) }) as CSSProperties;

/** A value alone: what an analysis before said of it is over. */
const plain = <T,>({ value, by, agent }: Shown<T>): Shown<T> => ({
	value,
	by,
	...(agent === undefined ? {} : { agent }),
});

/** `dimensions`, then those a new analysis left out while they hold what the reviewer hasn't saved, or a box they have open: saved, the server keeps them too. */
function withKept(
	dimensions: readonly ShownDimension[],
	store: FieldEdits,
): readonly ShownDimension[] {
	const ids = new Set(dimensions.map((d) => d.id));
	const kept = [...store.seen.values()].filter(
		(d) => !ids.has(d.id) && unsavedOf(store, d.id).held,
	);
	return [
		...dimensions,
		...kept.map((d) => ({
			...d,
			score: plain(d.score),
			headline: plain(d.headline),
			details: plain(d.details),
			older: true as const,
		})),
	];
}

/**
 * A save refused in closed details opens them, once the press under way is
 * over (it may be the one that closed them). Not while the reviewer types
 * in the open ones: the tile's mark says so instead.
 */
function useRefusals(
	dimensions: readonly ShownDimension[],
	store: FieldEdits,
	grid: RefObject<HTMLElement | null>,
	open: string | null,
	onOpen: (id: string) => void,
): void {
	const refusals = dimensions.map((d) => unsavedOf(store, d.id).refusal);
	const newest = Math.max(0, ...refusals);
	const id = dimensions[refusals.indexOf(newest)]?.id;
	const handled = useRef(newest);
	const latest = useRef({ open, onOpen });
	latest.current = { open, onOpen };
	useEffect(() => {
		if (newest <= handled.current || id === undefined) return;
		handled.current = newest;
		afterPress(() => {
			if (latest.current.open === id) return;
			const at = document.activeElement;
			if (at?.matches("textarea, input") && grid.current?.contains(at)) return;
			latest.current.onOpen(id);
		});
	}, [newest, id, grid]);
}

/**
 * The dimensions as square tiles in the agent's order (CAR-604, decision
 * 13), one open at a time: its details under its row, full width. They
 * follow their tile in the page's own order, so the keyboard goes from a
 * tile into them.
 */
export function Dimensions(props: {
	dimensions: readonly ShownDimension[];
	head: string;
	/** The agent's name. */
	agent: string;
	triage: Triage | null;
	/** The open tile's dimension. */
	open: string | null;
	onOpen: (id: string | null) => void;
}): ReactNode {
	const { open, onOpen } = props;
	const store = useFieldEdits();
	const dimensions = withKept(props.dimensions, store);
	const label = useId();
	const grid = useRef<HTMLDivElement>(null);
	useEffect(() => {
		for (const d of props.dimensions) store.seen.set(d.id, d);
	}, [props.dimensions, store]);
	useRefusals(dimensions, store, grid, open, onOpen);
	const [visited, setVisited] = useState<readonly string[]>([]);
	if (open !== null && !visited.includes(open)) setVisited([...visited, open]);
	const last = dimensions.length - 1;
	return (
		<section aria-labelledby={label} className={`${CARD} @container`}>
			<h3 id={label} className={`mb-2 ${SECTION_LABEL}`}>
				Dimensions
			</h3>
			<div ref={grid} className={TILES}>
				{dimensions.map((d, i) => {
					const id = `${label}-${d.id}`;
					const shown = d.id === open;
					const mounted = shown || visited.includes(d.id);
					return (
						<Fragment key={d.id}>
							<DimensionTile
								dimension={d}
								agent={props.agent}
								open={shown}
								unsaved={!shown && unsavedOf(store, d.id).waits}
								onToggle={() => onOpen(shown ? null : d.id)}
								controls={mounted ? id : undefined}
								style={place(() => 2 * i)}
								className={PLACE}
							/>
							{mounted && (
								<DimensionDetails
									id={id}
									dimension={d}
									head={props.head}
									triage={props.triage}
									hidden={!shown}
									// After the last tile of its row, before the next one's.
									style={place(
										(n) => 2 * Math.min(i - (i % n) + n - 1, last) + 1,
									)}
									className={PLACE}
								/>
							)}
						</Fragment>
					);
				})}
			</div>
		</section>
	);
}
