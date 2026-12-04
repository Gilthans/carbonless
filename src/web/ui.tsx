/** Only http(s) URLs from PR data become links; anything else renders as text. */
export function safeHref(url: string | undefined): string | undefined {
	if (!url) return undefined;
	try {
		const { protocol } = new URL(url);
		return protocol === "http:" || protocol === "https:" ? url : undefined;
	} catch {
		return undefined;
	}
}

/**
 * An error, on its parent's background (bad at 10%). `onCanvas`: right on the
 * page canvas, the same colour made opaque, so the canvas pattern never shows
 * through the text (CAR-400).
 */
export function ErrorMessage({
	error,
	onCanvas,
}: {
	error: Error;
	onCanvas?: boolean;
}) {
	return (
		<p
			role="alert"
			className={`rounded-md border border-bad/40 px-3 py-2 text-sm text-bad ${
				onCanvas ? "canvas-tint-bad" : "bg-bad/10"
			}`}
		>
			{error.message}
		</p>
	);
}
