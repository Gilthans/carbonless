// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChapterFoot } from "./ChapterFoot";

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["performance"] });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const NEXT = { number: "2", title: "Panel", words: "0% reviewed" };

describe("ChapterFoot", () => {
	it('names the next page with something unread, beside "All chapters"', () => {
		const onNext = vi.fn();
		const onList = vi.fn();
		render(<ChapterFoot next={NEXT} onNext={onNext} onList={onList} />);
		const next = screen.getByRole("button", {
			name: "Next: 2 Panel, 0% reviewed",
		});
		expect(next).toHaveTextContent("Next: 2 · Panel");
		fireEvent.click(next);
		expect(onNext).toHaveBeenCalledOnce();
		fireEvent.click(screen.getByRole("button", { name: "All chapters" }));
		expect(onList).toHaveBeenCalledOnce();
	});

	it("names a page with no number by its title (Unplaced, Housekeeping)", () => {
		render(
			<ChapterFoot
				next={{ title: "Unplaced", words: "0% reviewed" }}
				onNext={() => {}}
				onList={() => {}}
			/>,
		);
		expect(
			screen.getByRole("button", { name: "Next: Unplaced, 0% reviewed" }),
		).toHaveTextContent("Next: Unplaced");
	});

	it("with nothing unread in the PR, points to Final Verdict", () => {
		const onNext = vi.fn();
		render(<ChapterFoot next={null} onNext={onNext} onList={() => {}} />);
		fireEvent.click(screen.getByRole("button", { name: "Final Verdict" }));
		expect(onNext).toHaveBeenCalledOnce();
	});

	it("ignores a click that lands before ignoreClicksUntil (the page scrolled under the pointer)", () => {
		const onNext = vi.fn();
		const onList = vi.fn();
		const until = performance.now() + 400;
		render(
			<ChapterFoot
				next={NEXT}
				onNext={onNext}
				onList={onList}
				ignoreClicksUntil={until}
			/>,
		);
		expect(screen.getByTestId("chapter-foot")).toHaveAttribute(
			"data-clicks-from",
			String(Math.ceil(until)),
		);
		fireEvent.click(screen.getByTestId("chapter-foot-next"));
		fireEvent.click(screen.getByRole("button", { name: "All chapters" }));
		vi.advanceTimersByTime(399);
		fireEvent.click(screen.getByTestId("chapter-foot-next"));
		expect(onNext).not.toHaveBeenCalled();
		expect(onList).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		fireEvent.click(screen.getByTestId("chapter-foot-next"));
		expect(onNext).toHaveBeenCalledOnce();
	});

	it("a title holding HTML is text", () => {
		const { container } = render(
			<ChapterFoot
				next={{ number: "2", title: "<img src=x>", words: "0% reviewed" }}
				onNext={() => {}}
				onList={() => {}}
			/>,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByTestId("chapter-foot-next")).toHaveTextContent(
			"<img src=x>",
		);
	});
});
