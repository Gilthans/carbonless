import { useId } from "react";

/*
 * The empty-state art (CAR-405): a sugar skull whose one eye is the logo's
 * magnifier. Decoration only: aria-hidden, no pointer events, and it never
 * carries meaning the text beside it doesn't already say. Colours are the
 * design tokens (bone: ink and ink-soft; sockets: canvas; the lens's
 * glass: overlay; petals and flourishes: the brand five).
 */

/** The brand five, in the order the petals cycle through them. */
const BRAND = [
	"fill-magenta",
	"fill-orange",
	"fill-yellow",
	"fill-teal",
	"fill-violet",
] as const;

/** Ten petals around an eye socket, starting at brand colour `from`. */
function Petals(props: { cx: number; cy: number; from: number }) {
	const { cx, cy, from } = props;
	return (
		<>
			{Array.from({ length: 10 }, (_, i) => (
				<ellipse
					// biome-ignore lint/suspicious/noArrayIndexKey: a fixed ring.
					key={i}
					cx={cx}
					cy={cy - 15}
					rx={2.4}
					ry={4.2}
					className={BRAND[(i + from) % BRAND.length]}
					transform={`rotate(${i * 36} ${cx} ${cy})`}
				/>
			))}
		</>
	);
}

/**
 * The full calavera, for an empty state with room (a picker's "No
 * matches"). `face="lost"` is the error's face (no such review or page):
 * the lens cracked, the handle gone, the mouth turned down, so it never
 * reads as an empty answer.
 */
export function Calavera({
	size = 48,
	face = "empty",
	className = "",
}: {
	/** Width in px; the height follows (140:130). */
	size?: number;
	face?: "empty" | "lost";
	className?: string;
}) {
	const id = useId();
	const lens = `calavera-lens-${id}`;
	const lost = face === "lost";
	return (
		<svg
			aria-hidden
			focusable="false"
			data-testid="calavera"
			data-face={face}
			viewBox="0 0 140 130"
			width={size}
			height={(size * 130) / 140}
			className={`pointer-events-none shrink-0 ${className}`}
		>
			<defs>
				<linearGradient id={lens} x1="0" x2="1" y1="0" y2="1">
					<stop offset="0" className="[stop-color:var(--color-magenta)]" />
					<stop offset=".35" className="[stop-color:var(--color-orange)]" />
					<stop offset=".6" className="[stop-color:var(--color-yellow)]" />
					<stop offset="1" className="[stop-color:var(--color-violet)]" />
				</linearGradient>
			</defs>
			{/* The skull, and its shaded left side. */}
			<path
				d="M70 8C40 8 22 28 22 54c0 15 7 26 18 32v14c0 5 4 8 8 8h44c4 0 8-3 8-8V86c11-6 18-17 18-32C118 28 100 8 70 8Z"
				className="fill-ink"
			/>
			<path
				d="M70 8C40 8 22 28 22 54c0 15 7 26 18 32v14c0 5 4 8 8 8h6V90c-12-6-20-18-20-34C34 34 48 14 70 8Z"
				className="fill-ink-soft"
			/>
			{/* Left eye: a socket ringed with petals. */}
			<Petals cx={50} cy={54} from={0} />
			<circle cx={50} cy={54} r={12} className="fill-canvas" />
			<circle cx={46} cy={50} r={3} className="fill-ink" opacity={0.85} />
			{/* Right eye: the magnifier, or its cracked lens. */}
			<Petals cx={90} cy={54} from={2} />
			<circle cx={90} cy={54} r={12} className="fill-canvas" />
			{lost ? (
				<>
					<circle
						cx={90}
						cy={54}
						r={11}
						fill="none"
						strokeWidth={3}
						strokeDasharray="20 5 26 4 14 6"
						className="stroke-muted"
					/>
					<path
						d="M83 46l6 7-3 4 9 6M89 53l7-4"
						fill="none"
						strokeWidth={1.6}
						strokeLinecap="round"
						strokeLinejoin="round"
						className="stroke-ink-soft"
					/>
				</>
			) : (
				<>
					<circle cx={90} cy={54} r={9} className="fill-overlay" />
					<path
						d="M84 51h8M84 55h11M84 59h6"
						strokeWidth={1.8}
						strokeLinecap="round"
						className="stroke-teal"
					/>
					<circle
						cx={90}
						cy={54}
						r={11}
						fill="none"
						stroke={`url(#${lens})`}
						strokeWidth={4}
					/>
					<path
						d="M98 63l14 14"
						stroke={`url(#${lens})`}
						strokeWidth={7}
						strokeLinecap="round"
					/>
				</>
			)}
			{/* Nose. */}
			<path
				d="M70 66c-4 0-7 3-5 7l5 6 5-6c2-4-1-7-5-7Z"
				className="fill-canvas"
			/>
			{/* Mouth: a stitched smile, or turned down when lost. */}
			<path
				d={lost ? "M50 96q20-10 40 0" : "M50 88q20 10 40 0"}
				fill="none"
				strokeWidth={2.2}
				strokeLinecap="round"
				className="stroke-canvas"
			/>
			<path
				d={
					lost
						? "M56 90v7M63 88v8M70 87v8M77 88v8M84 90v7"
						: "M56 87v7M63 89v8M70 90v8M77 89v8M84 87v7"
				}
				strokeWidth={1.6}
				strokeLinecap="round"
				className="stroke-canvas"
			/>
			{/* The forehead's flower. */}
			<g transform="translate(70 26)">
				{[0, 1, 2, 3, 4, 5].map((i) => (
					<ellipse
						key={i}
						cx={0}
						cy={-6}
						rx={2.6}
						ry={5}
						className={BRAND[i % BRAND.length]}
						transform={`rotate(${i * 60})`}
					/>
				))}
				<circle r={2.4} className="fill-yellow" />
			</g>
			{/* Cheek swirls and dots. */}
			<path
				d="M30 68c4-6 10-6 12 0"
				fill="none"
				strokeWidth={2}
				strokeLinecap="round"
				className="stroke-magenta"
			/>
			<path
				d="M110 68c-4-6-10-6-12 0"
				fill="none"
				strokeWidth={2}
				strokeLinecap="round"
				className="stroke-teal"
			/>
			<circle cx={36} cy={76} r={1.6} className="fill-violet" />
			<circle cx={104} cy={76} r={1.6} className="fill-orange" />
			<circle cx={56} cy={34} r={1.4} className="fill-teal" />
			<circle cx={84} cy={34} r={1.4} className="fill-magenta" />
		</svg>
	);
}

/**
 * The small skull before a short empty state ("None", "No threads"):
 * 1em, in the text's own colour. Spacing is the caller's (a flex gap, or
 * a margin in running text).
 */
export function SkullGlyph({ className = "" }: { className?: string }) {
	return (
		<svg
			aria-hidden
			focusable="false"
			data-testid="skull-glyph"
			viewBox="0 0 24 24"
			width="1em"
			height="1em"
			fill="currentColor"
			className={`pointer-events-none inline-block shrink-0 align-[-0.15em] ${className}`}
		>
			<path
				d="M12 2.6C7.2 2.6 4.2 6 4.2 10.2c0 2.5 1.1 4.3 2.8 5.4v2.9c0 .8.6 1.4 1.4 1.4h7.2c.8 0 1.4-.6 1.4-1.4v-2.9c1.7-1.1 2.8-2.9 2.8-5.4 0-4.2-3-7.6-7.8-7.6Z"
				fill="none"
				stroke="currentColor"
				strokeWidth={1.5}
			/>
			<circle cx={12} cy={5.4} r={0.8} />
			<circle cx={9.6} cy={6.2} r={0.5} />
			<circle cx={14.4} cy={6.2} r={0.5} />
			<circle cx={8.8} cy={10.6} r={2.1} />
			<circle cx={15.2} cy={10.6} r={2.1} />
			<path d="M12 12.8l1 2h-2z" />
			<path
				d="M8.6 16.6q3.4 2.6 6.8 0"
				fill="none"
				stroke="currentColor"
				strokeWidth={1.4}
				strokeLinecap="round"
			/>
			<path
				d="M10.3 17.6v1.2M12 18v1.2M13.7 17.6v1.2"
				fill="none"
				stroke="currentColor"
				strokeWidth={1}
			/>
		</svg>
	);
}
