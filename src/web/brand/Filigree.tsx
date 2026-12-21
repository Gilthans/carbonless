import { useId } from "react";

/**
 * A sugar-skull flourish (swirls, two petals, dots), drawn on a 96×18 grid
 * with its petals and big dot at the outer end (x 96). Decoration only:
 * aria-hidden, no pointer events. `mirror` flips it for the label's left side.
 * The stroke and fill run from the label's violet at the outer end to the
 * brand magenta next to the label.
 */
export function Flourish({
	mirror = false,
	size = "h-3 w-16 sm:h-[18px] sm:w-24",
}: {
	mirror?: boolean;
	/** Tailwind width and height, 16:3 (the label's size by default). */
	size?: string;
}) {
	// useId's characters aren't all safe inside url(#…).
	const id = `flourish-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const paint = `url(#${id})`;
	return (
		<svg
			aria-hidden
			focusable="false"
			data-testid="flourish"
			viewBox="0 0 96 18"
			fill="none"
			className={`pointer-events-none min-w-0 shrink ${size} ${mirror ? "-scale-x-100" : ""}`}
		>
			<defs>
				<linearGradient id={id} x1="1" x2="0">
					<stop offset="0" style={{ stopColor: "var(--color-label)" }} />
					<stop offset="1" style={{ stopColor: "var(--color-magenta)" }} />
				</linearGradient>
			</defs>
			<g stroke={paint} strokeWidth="1.3" strokeLinecap="round">
				<path d="M88 9C78 9 74 3 65 4.5C58 6 59.5 13.5 52 13C45 12.5 46.5 5 39.5 5.5C33 6 33.5 12.5 27 12.5C21 12.5 19 7 14 6.5C9 6 6 9 7.5 11.5C9 14 13 12.5 12 10" />
				<path d="M72 9.5C70 13 66 15 61 14.5" />
				<path d="M46 5.5C44 2.5 41 1.5 37.5 2" />
			</g>
			<g fill={paint}>
				<ellipse
					cx="80"
					cy="5.5"
					rx="3.2"
					ry="1.4"
					transform="rotate(-30 80 5.5)"
				/>
				<ellipse
					cx="80"
					cy="12.5"
					rx="3.2"
					ry="1.4"
					transform="rotate(30 80 12.5)"
				/>
				<circle cx="92.5" cy="9" r="1.8" />
				<circle cx="58" cy="15.6" r="1" />
				<circle cx="34" cy="1.8" r="1" />
				<circle cx="21" cy="15" r=".9" />
				<circle cx="27" cy="3" r=".9" />
			</g>
		</svg>
	);
}

/**
 * Flourishes beside a dialog's large title: small on a phone, where the
 * title and its Close share the width; the label's size from sm up.
 */
export const TITLE_FLOURISH = "h-2.5 w-[53px] sm:h-[18px] sm:w-24";

/** Flourishes for small labels (Home's, a dialog's groups): 16:3 too. */
export const SMALL_FLOURISH = "h-2.5 w-[53px] sm:h-3 sm:w-16";

/**
 * A major section label between two mirrored flourishes. The label never
 * wraps; on a narrow screen the flourishes shrink first. Put it inside a
 * heading: the flourishes are hidden, so the heading's name is the label.
 */
export function FiligreeLabel({
	label,
	size,
	truncate = false,
}: {
	label: string;
	/** The flourishes' size (Flourish's `size`), for smaller labels. */
	size?: string;
	/**
	 * A label of the reader's own text (a book's name), which may be
	 * longer than the room: once the flourishes are gone it truncates,
	 * never overflowing what holds it.
	 */
	truncate?: boolean;
}) {
	return (
		<span className="flex items-center justify-center gap-2 sm:gap-2.5">
			<Flourish mirror size={size} />
			<span
				className={`shrink-0 whitespace-nowrap ${
					// The room less the two gaps (2.5 at most): the flourishes
					// shrink to nothing first.
					truncate ? "max-w-[calc(100%-1.25rem)] truncate" : ""
				}`}
			>
				{label}
			</span>
			<Flourish size={size} />
		</span>
	);
}
