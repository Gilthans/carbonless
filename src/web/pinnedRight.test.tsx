// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClippedFade, usePinnedRight } from "./pinnedRight";

/*
 * jsdom lays nothing out: a scroller's widths and scrollLeft are stubbed
 * here, as a browser's would be for text wider than its box.
 */
const WIDTH = 300;
const BOX = 100;
const left = new WeakMap<Element, number>();
/** Stubbed on HTMLElement's prototype, over jsdom's own on Element's. */
const STUBBED = ["scrollWidth", "clientWidth", "scrollLeft"];

beforeEach(() => {
	const proto = HTMLElement.prototype;
	Object.defineProperty(proto, "scrollWidth", {
		configurable: true,
		get: () => WIDTH,
	});
	Object.defineProperty(proto, "clientWidth", {
		configurable: true,
		get: () => BOX,
	});
	Object.defineProperty(proto, "scrollLeft", {
		configurable: true,
		get(this: Element) {
			return left.get(this) ?? 0;
		},
		set(this: Element, v: number) {
			left.set(this, Math.max(0, Math.min(v, WIDTH - BOX)));
		},
	});
});

afterEach(() => {
	cleanup();
	const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
	for (const k of STUBBED) delete proto[k];
});

function Path(props: { text: string }) {
	const { box, inner, clipped, onScroll } = usePinnedRight(props.text);
	return (
		<div>
			<div ref={box} data-testid="box" onScroll={onScroll}>
				<span ref={inner}>{props.text}</span>
			</div>
			<ClippedFade clipped={clipped} fade="from-band" />
		</div>
	);
}

describe("usePinnedRight", () => {
	it("starts scrolled to the right end, with the fade; scrolled back to the start, no fade; a new text pins it again", () => {
		const view = render(<Path text="src/a/very/long/path/file.ts" />);
		const box = screen.getByTestId("box");
		expect(box.scrollLeft).toBe(WIDTH - BOX);
		expect(screen.getByTestId("path-fade")).toHaveAttribute(
			"aria-hidden",
			"true",
		);
		box.scrollLeft = 0;
		fireEvent.scroll(box);
		expect(screen.queryByTestId("path-fade")).toBeNull();
		view.rerender(<Path text="src/another/long/path/other.ts" />);
		expect(box.scrollLeft).toBe(WIDTH - BOX);
		expect(screen.getByTestId("path-fade")).toBeInTheDocument();
	});
});
