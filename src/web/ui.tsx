import { SyncIcon } from "@primer/octicons-react";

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

/**
 * A failed load, apart from loading and empty: why, and Retry (CAR-432).
 * The caller shows its loading state again while the retry runs.
 */
export function ErrorWithRetry(props: {
	error: Error;
	onRetry: () => void;
	/** On the page's patterned canvas (ErrorMessage's `onCanvas`). */
	onCanvas?: boolean;
}) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			<ErrorMessage error={props.error} onCanvas={props.onCanvas} />
			<button
				type="button"
				onClick={props.onRetry}
				className={`flex h-10 items-center gap-1.5 rounded-md px-3 text-sm font-medium text-link hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${
					props.onCanvas ? "bg-canvas" : ""
				}`}
			>
				<SyncIcon size={14} aria-hidden />
				Retry
			</button>
		</div>
	);
}
