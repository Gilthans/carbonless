import { type ReactNode, useId } from "react";
import { Tooltip } from "./Tooltip";

/**
 * Below this size the paint drops are a pixel or less: noise, so the ring
 * spins alone.
 */
export const SPINNER_DROPS_MIN = 14;

/**
 * The spinner's drawing, `aria-hidden`: the logo's gradient ring (magenta,
 * orange, yellow, violet) on a dark track, giving off three drops of paint,
 * for a spinner inside something that has its own name and tooltip (a
 * button, a chip). Brand colours, decoration only: a text colour on it
 * or its parent doesn't tint it. Never shrinks. Still under reduced
 * motion.
 */
export function SpinnerIcon(props: { size?: number; className?: string }) {
	const size = props.size ?? 16;
	// One gradient per spinner: an id shared by many would point at the
	// first one's, gone when it unmounts.
	const gradient = `spinner-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	return (
		<svg
			aria-hidden
			width={size}
			height={size}
			viewBox="0 0 40 40"
			data-spinner=""
			className={`shrink-0 animate-spin motion-reduce:animate-none ${props.className ?? ""}`}
		>
			<defs>
				<linearGradient id={gradient} x1="0" x2="1" y1="0" y2="1">
					<stop offset="0" style={{ stopColor: "var(--color-magenta)" }} />
					<stop offset=".35" style={{ stopColor: "var(--color-orange)" }} />
					<stop offset=".6" style={{ stopColor: "var(--color-yellow)" }} />
					<stop offset="1" style={{ stopColor: "var(--color-violet)" }} />
				</linearGradient>
			</defs>
			<circle
				cx="20"
				cy="20"
				r="13"
				fill="none"
				strokeWidth="5"
				className="stroke-pressed"
			/>
			<circle
				cx="20"
				cy="20"
				r="13"
				fill="none"
				stroke={`url(#${gradient})`}
				strokeWidth="5"
				strokeLinecap="round"
				strokeDasharray="58 24"
				transform="rotate(-60 20 20)"
			/>
			{size >= SPINNER_DROPS_MIN && (
				<g data-spinner-drops="">
					<circle cx="35.5" cy="9" r="2.4" className="fill-teal" />
					<circle cx="6" cy="31" r="1.9" className="fill-magenta" />
					<circle cx="33" cy="33" r="1.5" className="fill-yellow" />
				</g>
			)}
		</svg>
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
