// @vitest-environment jsdom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewProgress } from "../../shared/progress";
import { ChapterList } from "./ChapterList";
import { UNPLACED } from "./model";
import { CH1, CH2, piecesModel, SUB } from "./piecesFixture";
import { sinceRows, sinceSectionLook } from "./Strip";
import type { SinceModel } from "./sinceModel";
import { phone } from "./testMedia";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function show(
	page: string | null,
	here: string | null = null,
	model = piecesModel(),
) {
	const onPage = vi.fn();
	const onClose = vi.fn();
	render(
		<div>
			<button type="button">Elsewhere</button>
			<button type="button" data-chapter-chip>
				Chip
			</button>
			<ChapterList
				model={model}
				page={page}
				here={here}
				unit="lines"
				onPage={onPage}
				onClose={onClose}
			/>
		</div>,
	);
	return { onPage, onClose };
}

/** A page that opens the list from a button and unmounts it on close, as the bar does. */
function Opener() {
	const [open, setOpen] = useState(false);
	return (
		<div>
			<button type="button">Elsewhere</button>
			<button type="button" data-chapter-chip onClick={() => setOpen(true)}>
				Chip
			</button>
			{open && (
				<ChapterList
					model={piecesModel()}
					page={CH1}
					here={null}
					unit="lines"
					onPage={() => {}}
					onClose={() => setOpen(false)}
				/>
			)}
		</div>
	);
}

describe("ChapterList", () => {
	it("lists All, every chapter with its progress, Housekeeping and Unplaced", () => {
		show(CH2);
		const list = screen.getByTestId("chapter-list");
		expect(
			within(list)
				.getAllByRole("button")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual([
			"All, 0% reviewed",
			"1 Routes, 0% reviewed",
			"2 Panel, 0% reviewed",
			"Housekeeping, nothing to read",
			"Unplaced, 3 lines, 0% reviewed",
		]);
		expect(
			within(list).getByRole("button", { name: /^2 Panel/ }),
		).toHaveAttribute("aria-current", "page");
	});

	it("shows the sections of the page shown, a dot on the one on screen; a section opens its page there", async () => {
		const { onPage, onClose } = show(CH1, SUB);
		const sections = screen.getByTestId("chapter-list-sections");
		const sub = within(sections).getByRole("button", {
			name: "1.1 Tools, 0% reviewed, on screen",
		});
		expect(within(sub).getByTestId("chapter-list-here")).toBeInTheDocument();
		await userEvent.click(sub);
		expect(onPage).toHaveBeenCalledWith(CH1, SUB);
		expect(onClose).toHaveBeenCalled();
	});

	it("a page with no subchapters lists no sections; another page's are not listed", () => {
		show(CH2);
		expect(screen.queryByTestId("chapter-list-sections")).toBeNull();
		expect(screen.queryByRole("button", { name: /^1\.1/ })).toBeNull();
	});

	it("a pick opens the page and closes the list", async () => {
		const { onPage, onClose } = show(CH1);
		await userEvent.click(screen.getByRole("button", { name: /^Unplaced/ }));
		expect(onPage).toHaveBeenCalledWith(UNPLACED, undefined);
		expect(onClose).toHaveBeenCalledOnce();
		await userEvent.click(screen.getByRole("button", { name: /^All,/ }));
		expect(onPage).toHaveBeenLastCalledWith(null, undefined);
	});

	it("a finished chapter has a tick", () => {
		show(null, null, piecesModel({ reviewed: ["k1", "t1"] }));
		expect(
			screen.getByRole("button", { name: "1 Routes, reviewed" }),
		).toBeInTheDocument();
	});

	it("on desktop: a popover, closed by Escape and a click outside, not by the chip", () => {
		const { onClose } = show(CH1);
		const list = screen.getByRole("dialog", { name: "Chapters" });
		expect(list).toHaveAttribute("data-layout", "popover");
		expect(list).not.toHaveAttribute("aria-modal");
		fireEvent.pointerDown(screen.getByRole("button", { name: "Chip" }));
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.pointerDown(within(list).getAllByRole("button")[0] as Element);
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
		expect(onClose).toHaveBeenCalledOnce();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it("on desktop the popover is 26rem wide at most (never wider than the viewport), and a title wraps to two lines rather than truncating at one", () => {
		show(CH1);
		const list = screen.getByRole("dialog", { name: "Chapters" });
		expect(list).toHaveClass("w-[min(26rem,calc(100vw-2rem))]");
		for (const title of screen.getAllByTestId("chapter-list-title")) {
			expect(title).toHaveClass("line-clamp-2");
			expect(title).not.toHaveClass("truncate");
		}
	});

	it("on a phone: a bottom sheet, modal, with Close", async () => {
		phone();
		const { onClose } = show(CH1);
		const sheet = screen.getByRole("dialog", { name: "Chapters" });
		expect(sheet).toHaveAttribute("data-layout", "sheet");
		expect(sheet).toHaveAttribute("aria-modal", "true");
		// A click outside is the backdrop's business on a phone.
		fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));
		expect(onClose).not.toHaveBeenCalled();
		await userEvent.click(within(sheet).getByRole("button", { name: "Close" }));
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("a title holding HTML is text", () => {
		show(null, null, piecesModel({ ch1: { title: "<img src=x>Routes" } }));
		expect(screen.getByTestId("chapter-list").querySelector("img")).toBeNull();
		expect(
			screen.getByRole("button", { name: "1 <img src=x>Routes, 0% reviewed" }),
		).toHaveTextContent("<img src=x>Routes");
	});

	it("gives focus back to what opened it on Escape, and after a pick", async () => {
		render(<Opener />);
		const chip = screen.getByRole("button", { name: "Chip" });
		await userEvent.click(chip);
		const list = screen.getByRole("dialog", { name: "Chapters" });
		expect(list).toContainElement(document.activeElement as HTMLElement);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByTestId("chapter-list")).toBeNull();
		expect(chip).toHaveFocus();
		await userEvent.click(chip);
		await userEvent.click(
			screen.getByRole("button", { name: /^2 Panel/ }) as HTMLElement,
		);
		expect(screen.queryByTestId("chapter-list")).toBeNull();
		expect(chip).toHaveFocus();
	});

	it("the popover closes when focus moves outside it", async () => {
		const { onClose } = show(CH1);
		const list = screen.getByRole("dialog", { name: "Chapters" });
		fireEvent.focusIn(within(list).getAllByRole("button")[1] as Element);
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.focusIn(screen.getByRole("button", { name: "Elsewhere" }));
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("the popover has no visible heading: the dialog is named by its label", () => {
		show(CH1);
		const list = screen.getByRole("dialog", { name: "Chapters" });
		expect(within(list).queryByRole("heading")).toBeNull();
		expect(list).not.toHaveTextContent(/^Chapters/);
	});

	it("a read Unplaced keeps the warning colour and gets the tick", () => {
		show(null, null, piecesModel({ reviewed: ["n1", "x1"] }));
		const row = screen.getByRole("button", { name: /^Unplaced/ });
		expect(row).toHaveAccessibleName("Unplaced, 3 lines, reviewed");
		expect(row).toHaveClass("text-warn");
		expect(row.querySelector(".text-ok")).not.toBeNull();
	});

	describe("the since view's subchapter rows (CAR-538)", () => {
		/** Nothing new anywhere (no units): the compared split read, or not. */
		const nothing = {
			progress: () => reviewProgress([]),
			state: () => "none",
			emptied: () => false,
		} as unknown as SinceModel;
		const at = { from: 1, to: 2 };
		function showSince(comparedFailed: boolean) {
			const model = piecesModel();
			render(
				<ChapterList
					model={model}
					page={CH1}
					here={null}
					unit="lines"
					onPage={() => {}}
					onClose={() => {}}
					since={{
						rows: sinceRows(model, nothing, at, "lines", false, comparedFailed),
						all: reviewProgress([]),
						sectionOf: (s) =>
							sinceSectionLook(s, nothing, at, "lines", false, comparedFailed),
					}}
				/>,
			);
			return within(screen.getByTestId("chapter-list-sections"));
		}

		it("the compared split failed: a subchapter row says so, with no meter, never nothing to read", () => {
			const sections = showSince(true);
			const row = sections.getByRole("button", {
				name: "1.1 Tools, PS1's chapters couldn't be read",
			});
			expect(row.getAttribute("aria-label")).not.toContain("nothing");
			expect(row.querySelector("[data-part=reviewed]")).toBeNull();
			expect(row).not.toHaveAttribute("data-dim");
		});

		it("nothing new: the strip's words, dimmed, no meter", () => {
			const sections = showSince(false);
			const row = sections.getByRole("button", {
				name: "1.1 Tools, nothing new since PS1",
			});
			expect(row).toHaveAttribute("data-dim", "true");
			expect(row.querySelector("[data-part=reviewed]")).toBeNull();
		});
	});
});
