// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UNPLACED } from "./model";
import { CH1, CH2, piecesModel } from "./piecesFixture";
import { Strip } from "./Strip";
import { phone } from "./testMedia";
import type { ChaptersState } from "./useChapters";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function show(state: ChaptersState, page: string | null = null) {
	const onPage = vi.fn();
	const onList = vi.fn();
	const onFullDiff = vi.fn();
	const view = render(
		<Strip
			state={state}
			page={page}
			unit="lines"
			onPage={onPage}
			onList={onList}
			onFullDiff={onFullDiff}
		/>,
	);
	return { ...view, onPage, onList, onFullDiff };
}

const ready = (
	opts: Parameters<typeof piecesModel>[0] = {},
	splitting = false,
): ChaptersState => ({ kind: "ready", model: piecesModel(opts), splitting });

describe("Strip", () => {
	it("draws nothing with the switch off, or with no split and no agent at work", () => {
		expect(show({ kind: "off" }).container).toBeEmptyDOMElement();
		cleanup();
		expect(
			show({ kind: "none", splitting: false }).container,
		).toBeEmptyDOMElement();
	});

	it("with no split yet and the agent at work: the spinner alone", () => {
		show({ kind: "none", splitting: true });
		const strip = screen.getByTestId("chapter-strip");
		expect(
			within(strip).getByRole("status", { name: "Splitting into chapters…" }),
		).toHaveTextContent("Splitting into chapters…");
		expect(within(strip).queryAllByRole("button")).toHaveLength(0);
	});

	it("loading: skeletons in the same row, busy, never an empty strip or a 0", () => {
		show({ kind: "loading", splitting: false });
		const strip = screen.getByTestId("chapter-strip");
		expect(strip).toHaveAttribute("aria-busy", "true");
		expect(
			within(strip).getByRole("status", { name: "Loading chapters" }),
		).toBeInTheDocument();
		expect(within(strip).getAllByTestId("chapter-strip-skeleton")).toHaveLength(
			4,
		);
		// Nothing that reads as an answer: no All, no chapter, no count.
		expect(within(strip).queryAllByRole("button")).toHaveLength(0);
		expect(strip.textContent).not.toMatch(/\d|All|Unplaced|[Nn]o chapters/);
	});

	it("failed: the error and Retry, which retries", async () => {
		const retry = vi.fn();
		show({ kind: "failed", retry });
		expect(screen.getByRole("alert")).toHaveTextContent("Chapters didn't load");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(retry).toHaveBeenCalledOnce();
	});

	it("the since view: Chapters: full diff only, with the link to the full diff", async () => {
		const { onFullDiff } = show({ kind: "since" });
		const strip = screen.getByTestId("chapter-strip");
		expect(strip).toHaveTextContent("Chapters:full diff only");
		await userEvent.click(
			screen.getByRole("button", {
				name: "Chapters: full diff only, open the full diff",
			}),
		);
		expect(onFullDiff).toHaveBeenCalledOnce();
	});

	it("ready: the list button, All, each chapter, Housekeeping and Unplaced, named with their progress", async () => {
		const { onPage, onList } = show(ready(), CH1);
		const strip = screen.getByRole("navigation", { name: "Chapters" });
		const names = within(strip)
			.getAllByRole("button")
			.map((b) => b.getAttribute("aria-label"));
		expect(names).toEqual([
			"All chapters",
			"All, 0% reviewed",
			"1 Routes, 0% reviewed",
			"2 Panel, 0% reviewed",
			"Housekeeping, nothing to read",
			"Unplaced, 3 lines, 0% reviewed",
		]);
		expect(
			screen.getByRole("button", { name: "1 Routes, 0% reviewed" }),
		).toHaveAttribute("aria-current", "page");
		expect(
			screen.getByRole("button", { name: "All, 0% reviewed" }),
		).not.toHaveAttribute("aria-current");
		await userEvent.click(screen.getByRole("button", { name: "All chapters" }));
		expect(onList).toHaveBeenCalledOnce();
		await userEvent.click(screen.getByRole("button", { name: /^2 Panel/ }));
		expect(onPage).toHaveBeenLastCalledWith(CH2);
		await userEvent.click(screen.getByRole("button", { name: /^All,/ }));
		expect(onPage).toHaveBeenLastCalledWith(null);
		await userEvent.click(screen.getByRole("button", { name: /^Unplaced/ }));
		expect(onPage).toHaveBeenLastCalledWith(UNPLACED);
		// Unplaced with something unread is in the warning colour, its lines counted.
		const unplaced = screen.getByTestId("chapter-strip-unplaced");
		expect(unplaced).toHaveAttribute("data-warn", "true");
		expect(unplaced).toHaveClass("text-warn");
		expect(unplaced).toHaveTextContent("3");
	});

	it("Unplaced holding only a file-level change is still in the strip, with no line count", () => {
		show(ready({ hold: "all" }));
		const unplaced = screen.getByTestId("chapter-strip-unplaced");
		expect(unplaced).toHaveAccessibleName("Unplaced, 0% reviewed");
		expect(unplaced).toHaveAttribute("data-warn", "true");
		expect(unplaced.textContent).not.toMatch(/\d/);
	});

	it("a read Unplaced keeps the warning colour and gets the tick", () => {
		show(ready({ reviewed: ["n1", "x1"] }));
		const unplaced = screen.getByTestId("chapter-strip-unplaced");
		expect(unplaced).toHaveAccessibleName("Unplaced, 3 lines, reviewed");
		expect(unplaced).toHaveAttribute("data-done", "true");
		expect(unplaced).toHaveAttribute("data-warn", "true");
		expect(unplaced).toHaveClass("text-warn");
		expect(unplaced.querySelector(".text-ok")).not.toBeNull();
	});

	it("Unplaced keeps the warning colour as the current item", () => {
		show(ready(), UNPLACED);
		const unplaced = screen.getByTestId("chapter-strip-unplaced");
		expect(unplaced).toHaveAttribute("aria-current", "page");
		expect(unplaced).toHaveClass("text-warn");
		expect(unplaced).not.toHaveClass("text-ink");
		expect(unplaced).not.toHaveClass("text-ink-soft");
	});

	it("the current item, its whole title shown, has no tip; one open when it became current closes", async () => {
		const user = userEvent.setup();
		const view = show(ready(), null);
		const item = () => screen.getByRole("button", { name: /^2 Panel/ });
		// Focused from the keyboard, as a click focuses it: the tip shows.
		for (let i = 0; i < 10 && document.activeElement !== item(); i++)
			await user.tab();
		expect(item()).toHaveFocus();
		// The tip repeats the name, so it is aria-hidden: found by its role's attribute.
		const tip = () => document.querySelector('[role="tooltip"]:not([hidden])');
		expect(tip()).toHaveTextContent("Panel");
		view.rerender(
			<Strip
				state={ready()}
				page={CH2}
				unit="lines"
				onPage={view.onPage}
				onList={view.onList}
				onFullDiff={view.onFullDiff}
			/>,
		);
		expect(tip()).toBeNull();
		await user.unhover(item());
		await user.hover(item());
		await user.tab();
		await user.tab({ shift: true });
		expect(item()).toHaveFocus();
		expect(tip()).toBeNull();
	});

	it("a finished chapter is a tick and its number; the current one shows its whole title", () => {
		show(ready({ reviewed: ["k1", "t1"] }), CH2);
		const done = screen.getByRole("button", { name: "1 Routes, reviewed" });
		expect(done).toHaveAttribute("data-done", "true");
		expect(done).toHaveTextContent(/^1$/);
		const current = screen.getByRole("button", { name: /^2 Panel/ });
		const title = within(current).getByTestId("chapter-strip-title");
		expect(title).toHaveTextContent("Panel");
		expect(title).not.toHaveClass("truncate");
		// Others truncate.
		expect(
			within(screen.getByRole("button", { name: /^Housekeeping/ })).getByTestId(
				"chapter-strip-title",
			),
		).toHaveClass("truncate");
	});

	it("a finished chapter that is the current one keeps its title", () => {
		show(ready({ reviewed: ["k1", "t1"] }), CH1);
		expect(
			screen.getByRole("button", { name: "1 Routes, reviewed" }),
		).toHaveTextContent("1Routes");
	});

	it("while the agent is at work, the spinner is the last item and says how far the split is", () => {
		show(ready({}, true));
		const strip = screen.getByRole("navigation", { name: "Chapters" });
		const spinner = within(strip).getByRole("status", {
			name: "25 of 28 lines placed",
		});
		expect(spinner).toHaveTextContent("Splitting into chapters…");
		expect(strip.lastElementChild).toContainElement(spinner);
	});

	it("a title holding HTML is text", () => {
		const { container } = show(
			ready({ ch1: { title: '<img src=x onerror="alert(1)">Routes' } }),
			CH1,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getAllByTestId("chapter-strip-title")[0]).toHaveTextContent(
			'<img src=x onerror="alert(1)">Routes',
		);
	});

	it("on a phone, chapters other than the current one show their number alone", () => {
		phone();
		show(ready(), CH1);
		expect(screen.getByRole("button", { name: /^2 Panel/ })).toHaveTextContent(
			/^2$/,
		);
		expect(screen.getByRole("button", { name: /^1 Routes/ })).toHaveTextContent(
			"1Routes",
		);
		// One row that scrolls sideways inside itself.
		expect(screen.getByTestId("chapter-strip")).toHaveClass("overflow-x-auto");
	});
});
