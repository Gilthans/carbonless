/** Scissors, 16px, in the octicons' style (they have none): split and Advanced. */
export function ScissorsIcon({ className }: { className?: string }) {
	return (
		<svg
			aria-hidden
			viewBox="0 0 24 24"
			width={16}
			height={16}
			fill="none"
			stroke="currentColor"
			strokeWidth={2}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={`shrink-0 ${className ?? ""}`}
		>
			<circle cx="6" cy="6" r="3" />
			<circle cx="6" cy="18" r="3" />
			<path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12" />
		</svg>
	);
}
