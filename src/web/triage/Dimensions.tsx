import {
	type CSSProperties,
	Fragment,
	type ReactNode,
	useId,
	useState,
} from "react";
import type { ShownDimension } from "../../shared/triage";
import { DimensionDetails } from "./DimensionDetails";
import { DimensionTile } from "./DimensionTile";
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
	const { dimensions, open, onOpen } = props;
	const label = useId();
	const [visited, setVisited] = useState<readonly string[]>([]);
	if (open !== null && !visited.includes(open)) setVisited([...visited, open]);
	const last = dimensions.length - 1;
	return (
		<section aria-labelledby={label} className={`${CARD} @container`}>
			<h3 id={label} className={`mb-2 ${SECTION_LABEL}`}>
				Dimensions
			</h3>
			<div className={TILES}>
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
									onFailed={() => onOpen(d.id)}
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
