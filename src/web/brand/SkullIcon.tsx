import type { ReactNode } from "react";

/**
 * A small calavera (sugar skull), drawn in `currentColor` so it takes its
 * meaning colour from the text around it. Decorative: always aria-hidden, the
 * word beside it names the thing.
 *
 * - smile: Approve (a grin with stitches)
 * - talk: Comment (an open mouth)
 * - stern: Request changes (frowning brows, a flat stitched mouth)
 * - agent: the AI agent (big eyes, a sparkle nose)
 */
export type SkullKind = "smile" | "talk" | "stern" | "agent";

const MOUTH: Record<SkullKind, ReactNode> = {
	smile: (
		<>
			<path
				d="M8.6 16.6q3.4 2.6 6.8 0"
				stroke="currentColor"
				strokeWidth="1.4"
				fill="none"
				strokeLinecap="round"
			/>
			<path
				d="M10.3 17.6v1.2M12 18v1.2M13.7 17.6v1.2"
				stroke="currentColor"
				strokeWidth="1"
			/>
		</>
	),
	talk: <ellipse cx="12" cy="17.6" rx="1.9" ry="1.6" fill="currentColor" />,
	stern: (
		<>
			<path
				d="M7 7.6l3.4 1.4M17 7.6l-3.4 1.4M9 17.4h6"
				stroke="currentColor"
				strokeWidth="1.4"
				strokeLinecap="round"
			/>
			<path
				d="M10.5 16.6v1.6M13.5 16.6v1.6"
				stroke="currentColor"
				strokeWidth="1"
			/>
		</>
	),
	agent: (
		<path
			d="M9.4 17h5.2M10.7 16.3v1.5M12 16.3v1.5M13.3 16.3v1.5"
			stroke="currentColor"
			strokeWidth="1"
			strokeLinecap="round"
		/>
	),
};

export function SkullIcon({
	kind,
	size = 16,
	className = "",
}: {
	kind: SkullKind;
	/** Pixels, like an octicon's `size`: the skull fills it as one would. */
	size?: number;
	className?: string;
}) {
	const agent = kind === "agent";
	return (
		<svg
			aria-hidden
			focusable="false"
			data-skull={kind}
			// Cropped to the skull, so it fills a 16px slot like an octicon.
			viewBox="2.4 1.8 19.2 19.2"
			width={size}
			height={size}
			className={`pointer-events-none inline-block shrink-0 ${className}`}
		>
			<path
				d="M12 2.6C7.2 2.6 4.2 6 4.2 10.2c0 2.5 1.1 4.3 2.8 5.4v2.9c0 .8.6 1.4 1.4 1.4h7.2c.8 0 1.4-.6 1.4-1.4v-2.9c1.7-1.1 2.8-2.9 2.8-5.4 0-4.2-3-7.6-7.8-7.6Z"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.5"
			/>
			<g fill="currentColor">
				<circle cx="12" cy="5.4" r=".8" />
				<circle cx="9.6" cy="6.2" r=".5" />
				<circle cx="14.4" cy="6.2" r=".5" />
				{agent ? (
					<>
						<circle cx="8.6" cy="10.4" r="2.5" />
						<circle cx="15.4" cy="10.4" r="2.5" />
						<path d="M12 12.4l.7 1.3 1.3.7-1.3.7-.7 1.3-.7-1.3-1.3-.7 1.3-.7z" />
					</>
				) : (
					<>
						<circle cx="8.8" cy="10.6" r="2.1" />
						<circle cx="15.2" cy="10.6" r="2.1" />
						<path d="M12 12.8l1 2h-2z" />
					</>
				)}
			</g>
			{agent && (
				<g className="fill-canvas">
					<circle cx="8.6" cy="10.4" r="1" />
					<circle cx="15.4" cy="10.4" r="1" />
				</g>
			)}
			{MOUTH[kind]}
		</svg>
	);
}

/** A verdict's skull as an icon component, for slots that take an octicon. */
type SkullSlot = (props: { size?: number; className?: string }) => ReactNode;
const slot =
	(kind: SkullKind): SkullSlot =>
	({ size, className }) => (
		<SkullIcon kind={kind} size={size} className={className} />
	);
export const SmileSkullIcon = slot("smile");
export const TalkSkullIcon = slot("talk");
export const SternSkullIcon = slot("stern");
