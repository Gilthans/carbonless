import { type ReactNode, useId } from "react";
import { Tooltip } from "./Tooltip";

/**
 * Below this size the paint drops are a pixel or less: noise, so the ring
 * spins alone.
 */
export const SPINNER_DROPS_MIN = 14;

/** The ring's share of the spinner's box: the handle takes the rest. */
const RING_SHARE = 0.75;

/**
 * The spinner's drawing, `aria-hidden`: the logo's magnifier. Its gradient
 * ring (magenta, orange, yellow, violet) spins on a dark track, giving off
 * three drops of paint, over the logo's handle (violet, magenta, orange),
 * which stays put. For a spinner inside something that has its own name
 * and tooltip (a button, a chip). Brand colours, decoration only: a text
 * colour on it or its parent doesn't tint it. Never shrinks. Still under
 * reduced motion.
 */
export function SpinnerIcon(props: { size?: number; className?: string }) {
	const size = props.size ?? 16;
	// One gradient per spinner: an id shared by many would point at the
	// first one's, gone when it unmounts.
	const id = `spinner-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const ring = size * RING_SHARE;
	return (
		<span
			aria-hidden
			data-spinner=""
			style={{ width: size, height: size }}
			className={`relative block shrink-0 ${props.className ?? ""}`}
		>
			{/* The ring, spinning about its own centre (the box's top left). */}
			<svg
				aria-hidden
				width={ring}
				height={ring}
				viewBox="0 0 30 30"
				// The drops orbit a little past the box (a pixel at most).
				overflow="visible"
				data-spinner-ring=""
				className="relative z-[1] block animate-spin motion-reduce:animate-none"
			>
				<defs>
					<linearGradient id={id} x1="0" x2="1" y1="0" y2="1">
						<stop offset="0" style={{ stopColor: "var(--color-magenta)" }} />
						<stop offset=".35" style={{ stopColor: "var(--color-orange)" }} />
						<stop offset=".6" style={{ stopColor: "var(--color-yellow)" }} />
						<stop offset="1" style={{ stopColor: "var(--color-violet)" }} />
					</linearGradient>
				</defs>
				<circle
					cx="15"
					cy="15"
					r="10"
					fill="none"
					strokeWidth="4"
					className="stroke-pressed"
				/>
				<circle
					cx="15"
					cy="15"
					r="10"
					fill="none"
					stroke={`url(#${id})`}
					strokeWidth="4"
					strokeLinecap="round"
					strokeDasharray="44.6 18.2"
					transform="rotate(-60 15 15)"
				/>
				{size >= SPINNER_DROPS_MIN && (
					<g data-spinner-drops="">
						<circle cx="25.6" cy="5.2" r="2.1" className="fill-teal" />
						<circle cx="3.6" cy="23.4" r="1.7" className="fill-magenta" />
						<circle cx="27.6" cy="19.4" r="1.3" className="fill-yellow" />
					</g>
				)}
			</svg>
			{/* The handle, under the ring, still. */}
			<svg
				aria-hidden
				width={size}
				height={size}
				viewBox="0 0 40 40"
				data-spinner-handle=""
				className="absolute inset-0"
			>
				<defs>
					<linearGradient id={`${id}-h`} x1="1" x2="0" y1="0" y2="1">
						<stop offset="0" style={{ stopColor: "var(--color-violet)" }} />
						<stop offset=".5" style={{ stopColor: "var(--color-magenta)" }} />
						<stop offset="1" style={{ stopColor: "var(--color-orange)" }} />
					</linearGradient>
				</defs>
				<line
					x1="22.5"
					y1="22.5"
					x2="35.5"
					y2="35.5"
					stroke={`url(#${id}-h)`}
					strokeWidth="5.5"
					strokeLinecap="round"
				/>
			</svg>
		</span>
	);
}

/**
 * Something is loading here (design principle 8): the spinning ring, with
 * a tooltip and an accessible name saying what (`label`, "Loading
 * comments"), and `children` as visible text beside it when given
 * ("Opening…"). `role="status"` gives tests and assistive tech a named
 * landmark to find; an icon-only one isn't read out when it appears (no
 * text inside), so many on a page don't flood a screen reader.
 */
export function Spinner(props: {
	label: string;
	size?: number;
	className?: string;
	testId?: string;
	children?: ReactNode;
}) {
	return (
		<Tooltip content={props.label} describe={false}>
			{(trigger) => (
				<span
					{...trigger}
					role="status"
					aria-label={props.label}
					data-testid={props.testId}
					className={`inline-flex shrink-0 items-center gap-2 text-muted ${props.className ?? ""}`}
				>
					<SpinnerIcon size={props.size} />
					{props.children}
				</span>
			)}
		</Tooltip>
	);
}

/**
 * A bar where text is still on its way (a skeleton's line): the overlay
 * grey with a faint brand-coloured sweep (magenta, yellow, teal) passing
 * over it (`.skeleton-sweep`, index.css); still under reduced motion.
 */
export function SkeletonBar(props: { className: string }) {
	return (
		<div
			aria-hidden
			className={`skeleton-sweep h-3 rounded bg-overlay ${props.className}`}
		/>
	);
}
