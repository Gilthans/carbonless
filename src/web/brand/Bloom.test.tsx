// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileBloom, ReviewBloom } from "./Bloom";
import { FILE_BLOOM_MS, noteOwnMark, resetOwnMarks } from "./bloomRules";

function File({ done, path = "src/a.ts" }: { done: boolean; path?: string }) {
	const anchor = useRef<HTMLSpanElement>(null);
	return (
		<>
			<span ref={anchor}>status</span>
			<FileBloom done={done} path={path} anchor={anchor} />
		</>
	);
}

function Review({ complete }: { complete: boolean }) {
	const anchor = useRef<HTMLSpanElement>(null);
	return (
		<>
			<span ref={anchor}>meter</span>
			<ReviewBloom complete={complete} anchor={anchor} />
		</>
	);
}

const reduce = (on: boolean) =>
	vi.stubGlobal(
		"matchMedia",
		vi.fn((query: string) => ({
			matches: on && query.includes("reduce"),
			media: query,
			addEventListener() {},
			removeEventListener() {},
		})),
	);

describe("FileBloom", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		reduce(false);
	});
	afterEach(() => {
		cleanup();
		resetOwnMarks();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("doesn't bloom for a file loaded done", () => {
		noteOwnMark("src/a.ts");
		render(<File done />);
		expect(screen.queryByTestId("file-bloom")).toBeNull();
	});

	it("blooms once the reviewer's mark finishes the file, then is gone", () => {
		const { rerender } = render(<File done={false} />);
		noteOwnMark("src/a.ts");
		rerender(<File done />);
		const bloom = screen.getByTestId("file-bloom");
		expect(bloom).toHaveAttribute("aria-hidden", "true");
		expect(bloom).toHaveClass("pointer-events-none");
		// A portal on the body, never in the header's layout.
		expect(bloom.parentElement).toBe(document.body);
		act(() => vi.advanceTimersByTime(FILE_BLOOM_MS + 1));
		expect(screen.queryByTestId("file-bloom")).toBeNull();
	});

	it("doesn't bloom when another file was marked", () => {
		const { rerender } = render(<File done={false} />);
		noteOwnMark("src/b.ts");
		rerender(<File done />);
		expect(screen.queryByTestId("file-bloom")).toBeNull();
	});

	it("doesn't bloom with reduced motion", () => {
		reduce(true);
		const { rerender } = render(<File done={false} />);
		noteOwnMark("src/a.ts");
		rerender(<File done />);
		expect(screen.queryByTestId("file-bloom")).toBeNull();
	});
});

describe("ReviewBloom", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		reduce(false);
	});
	afterEach(() => {
		cleanup();
		resetOwnMarks();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("blooms when an own mark completes the review, never on load", () => {
		noteOwnMark("src/a.ts");
		const { unmount } = render(<Review complete />);
		expect(screen.queryByTestId("review-bloom")).toBeNull();
		unmount();
		const second = render(<Review complete={false} />);
		noteOwnMark("src/a.ts");
		second.rerender(<Review complete />);
		expect(screen.getByTestId("review-bloom")).toHaveAttribute(
			"aria-hidden",
			"true",
		);
		act(() => vi.advanceTimersByTime(1_001));
		expect(screen.queryByTestId("review-bloom")).toBeNull();
	});
});
