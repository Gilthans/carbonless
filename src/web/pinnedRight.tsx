/**
 * A path in its own horizontal scroller, kept scrolled fully right so the
 * file name shows; scrolling left reveals the rest (the file headers'
 * PathScroller, Used in's file headers). Re-pinned when the text or the
 * available width changes.
 */
import {
	type RefObject,
	type UIEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

export interface PinnedRight {
	/** The scroller (overflow-x-auto, whitespace-nowrap). */
	box: RefObject<HTMLDivElement | null>;
	/** Its content: a change in its width re-pins too. */
	inner: RefObject<HTMLSpanElement | null>;
	/** More of the text sits to the left (scrolled off). */
	clipped: boolean;
	onScroll: (event: UIEvent<HTMLElement>) => void;
}

/** Keeps `box` scrolled to its right end whenever `text` or a width changes. */
export function usePinnedRight(text: string): PinnedRight {
	const box = useRef<HTMLDivElement>(null);
	const inner = useRef<HTMLSpanElement>(null);
	const [clipped, setClipped] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-pin on a new text.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		const toEnd = () => {
			el.scrollLeft = el.scrollWidth;
			setClipped(el.scrollLeft > 0);
		};
		toEnd();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(toEnd);
		observer.observe(el);
		if (inner.current) observer.observe(inner.current);
		return () => observer.disconnect();
	}, [text]);
	return {
		box,
		inner,
		clipped,
		onScroll: (event) => setClipped(event.currentTarget.scrollLeft > 0),
	};
}

/**
 * The left edge's fade with "…" while the text is clipped. `fade`: its
 * start color, the background behind the text; `text`: the text's size.
 */
export function ClippedFade(props: {
	clipped: boolean;
	fade: string;
	text?: string;
	testId?: string;
}) {
	if (!props.clipped) return null;
	return (
		<span
			aria-hidden
			data-testid={props.testId ?? "path-fade"}
			className={`pointer-events-none absolute inset-y-0 left-0 flex w-6 items-center bg-gradient-to-r ${props.fade} from-40% to-transparent font-mono ${props.text ?? "text-sm"} text-faint`}
		>
			…
		</span>
	);
}
