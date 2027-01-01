import type { ReactNode } from "react";
import { FiligreeLabel } from "../brand/Filigree";
import { Tooltip } from "../Tooltip";

/** A Global settings button: 40px, outlined. */
export const BUTTON =
	"inline-flex h-10 shrink-0 items-center gap-2 rounded-md border border-line-strong px-3 text-sm font-semibold text-ink hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60";

/** A switch's drawing, inside a button with the role; `hidden`: a spinner takes its place. */
export function SwitchTrack(props: { on: boolean; hidden?: boolean }) {
	return (
		<span
			aria-hidden
			className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors motion-reduce:transition-none ${props.hidden ? "invisible" : ""} ${
				props.on ? "border-accent bg-accent" : "border-line-strong bg-pressed"
			}`}
		>
			<span
				className={`absolute top-0.5 h-3.5 w-3.5 rounded-full transition-[left] motion-reduce:transition-none ${
					props.on ? "left-[1.125rem] bg-canvas" : "left-0.5 bg-muted"
				}`}
			/>
		</span>
	);
}

/** One line of a section: an icon, then its content. */
export function Row(props: {
	icon: ReactNode;
	label: string;
	testId?: string;
	children: ReactNode;
}) {
	return (
		<div
			data-testid={props.testId}
			className="flex min-h-10 min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
		>
			<Tooltip content={props.label} describe={false}>
				{(trigger) => (
					<span
						{...trigger}
						role="img"
						aria-label={props.label}
						className="flex w-4 shrink-0 text-muted"
					>
						{props.icon}
					</span>
				)}
			</Tooltip>
			{props.children}
		</div>
	);
}

/**
 * A section's heading bar, as Overview's, over the section's `px-4 py-3`
 * padding: raised, ruled off, its label centred between flourishes.
 */
export const SECTION_HEADER =
	"-mx-4 -mt-3 mb-2 rounded-t-lg border-b border-line bg-raised px-4 py-2.5 text-xs font-semibold tracking-[0.18em] text-label uppercase";

/** A section of the page: its heading, then its rows. */
export function Section(props: {
	title: string;
	busy?: boolean;
	children: ReactNode;
}) {
	const name = props.title.toLowerCase();
	// An id has no spaces (aria-labelledby splits on them); the test id
	// keeps the title as it is.
	const id = `settings-${name.replace(/\s+/g, "-")}`;
	return (
		<section
			aria-labelledby={id}
			aria-busy={props.busy || undefined}
			data-testid={`settings-${name}`}
			className="rounded-lg border border-line bg-surface px-4 py-3"
		>
			{/* Overview's section header, over the section's padding. */}
			<h2 id={id} className={SECTION_HEADER}>
				<FiligreeLabel label={props.title} />
			</h2>
			<div className="space-y-1 text-sm">{props.children}</div>
		</section>
	);
}
