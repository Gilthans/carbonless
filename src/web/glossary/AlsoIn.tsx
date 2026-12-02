/**
 * A clash's other definitions (CAR-377): under the winning entry (its card
 * and its pane), one line per entry it hides, "Also in <book> ›". Tapping
 * a line expands that definition in place, with its books; in the pane it
 * also offers Open, which opens that entry's own pane (with back).
 */
import {
	BookIcon,
	ChevronDownIcon,
	ChevronRightIcon,
} from "@primer/octicons-react";
import { useState } from "react";
import type { GlossaryIndex, HiddenEntry } from "../../shared/glossary";
import { GlossaryText } from "./GlossaryText";

/** Its books' names, " · " between: where a hidden entry lives. */
export const bookNames = (entry: { books: { name: string }[] }): string =>
	entry.books.map((b) => b.name).join(" · ");

export function AlsoIn(props: {
	/** The winning entry's id. */
	entry: string;
	hidden: readonly HiddenEntry[] | undefined;
	index?: GlossaryIndex;
	onLink: (entry: string) => void;
	onFile?: () => void;
	/** The pane's Open; none in the card. */
	onOpen?: (entry: string) => void;
}) {
	const behind = props.hidden?.filter((h) => h.behind === props.entry) ?? [];
	if (behind.length === 0) return null;
	return (
		<ul data-testid="glossary-also-in" className="space-y-1.5">
			{behind.map((h) => (
				<Line key={h.id} {...props} other={h} />
			))}
		</ul>
	);
}

function Line(
	props: Parameters<typeof AlsoIn>[0] & {
		other: HiddenEntry;
	},
) {
	const { other } = props;
	const [open, setOpen] = useState(false);
	const names = bookNames(other);
	return (
		<li
			data-entry={other.id}
			className="rounded-md border border-dashed border-edge text-xs text-muted"
		>
			<button
				type="button"
				aria-expanded={open}
				data-testid="glossary-also-in-line"
				onClick={() => setOpen((o) => !o)}
				className="flex min-h-10 w-full items-center gap-1.5 rounded-md px-2.5 text-left hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
			>
				<span className="min-w-0 flex-1 truncate">
					Also in{" "}
					<b className="font-semibold text-ink-soft">
						<BookIcon size={12} aria-hidden className="mr-0.5 inline" />
						{names}
					</b>
				</span>
				{open ? (
					<ChevronDownIcon size={14} aria-hidden />
				) : (
					<ChevronRightIcon size={14} aria-hidden />
				)}
			</button>
			{open && (
				<div
					data-testid="glossary-also-in-definition"
					className="space-y-1.5 px-2.5 pb-2 text-sm text-ink-soft"
				>
					<GlossaryText
						text={other.definition}
						index={props.index}
						self={other.id}
						onLink={props.onLink}
						onFile={props.onFile}
					/>
					{props.onOpen && (
						<button
							type="button"
							onClick={() => props.onOpen?.(other.id)}
							className="flex h-10 items-center rounded-md border border-line-strong px-3 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							Open
						</button>
					)}
				</div>
			)}
		</li>
	);
}
