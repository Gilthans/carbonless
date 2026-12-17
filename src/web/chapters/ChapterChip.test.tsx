// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProgressBar } from "../files/ProgressBar";
import { CHIP_HEIGHT, ChapterChip } from "./ChapterChip";
import { UNPLACED } from "./model";
import { CH1, CH2, piecesModel } from "./piecesFixture";
import { phone } from "./testMedia";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("ChapterChip", () => {
	it("is the number and title of the page, named with its progress, and opens the list", async () => {
		const onOpen = vi.fn();
		render(<ChapterChip model={piecesModel()} page={CH2} onOpen={onOpen} />);
		const chip = screen.getByRole("button", {
			name: "2 Panel, 0% reviewed · all chapters",
		});
		expect(chip).toHaveTextContent("2Panel");
		expect(chip).toHaveAttribute("aria-haspopup", "dialog");
		await userEvent.click(chip);
		expect(onOpen).toHaveBeenCalledOnce();
	});

	it('is "All" on All, and Unplaced on its page', () => {
		const model = piecesModel();
		const { rerender } = render(
			<ChapterChip model={model} page={null} onOpen={() => {}} />,
		);
		expect(screen.getByTestId("chapter-chip")).toHaveAccessibleName(
			"All, 0% reviewed · all chapters",
		);
		rerender(<ChapterChip model={model} page={UNPLACED} onOpen={() => {}} />);
		expect(screen.getByTestId("chapter-chip")).toHaveTextContent("Unplaced");
	});

	it("on a phone, the number alone", () => {
		phone();
		render(<ChapterChip model={piecesModel()} page={CH1} onOpen={() => {}} />);
		const chip = screen.getByTestId("chapter-chip");
		expect(chip).toHaveTextContent(/^1$/);
		expect(chip).toHaveAccessibleName("1 Routes, 0% reviewed · all chapters");
	});

	it("on a phone, All keeps its word and Unplaced is its icon alone, each with its whole name", () => {
		phone();
		const model = piecesModel();
		const { rerender } = render(
			<ChapterChip model={model} page={null} onOpen={() => {}} />,
		);
		const chip = () => screen.getByTestId("chapter-chip");
		expect(chip()).toHaveTextContent(/^All$/);
		rerender(<ChapterChip model={model} page={UNPLACED} onOpen={() => {}} />);
		expect(chip()).toHaveTextContent(/^$/);
		expect(chip()).toHaveAccessibleName(/^Unplaced, .* · all chapters$/);
	});

	it("a title holding HTML is text", () => {
		const { container } = render(
			<ChapterChip
				model={piecesModel({ ch1: { title: "<b>bold</b>" } })}
				page={CH1}
				onOpen={() => {}}
			/>,
		);
		expect(container.querySelector("b")).toBeNull();
		expect(screen.getByTestId("chapter-chip-title")).toHaveTextContent(
			"<b>bold</b>",
		);
	});
});

describe("ProgressBar's lead", () => {
	const progress = piecesModel().all;

	it("sits before the unit picker, inside the picker's group", () => {
		render(
			<ProgressBar
				progress={progress}
				unit="lines"
				onUnitChange={() => {}}
				lead={
					<ChapterChip model={piecesModel()} page={CH1} onOpen={() => {}} />
				}
			/>,
		);
		const group = screen.getByTestId("progress-bar-picker");
		const chip = screen.getByTestId("chapter-chip");
		const picker = screen.getByRole("combobox");
		expect(group).toContainElement(chip);
		expect(group).toContainElement(picker);
		expect(
			chip.compareDocumentPosition(picker) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("keeps the bar's height: the chip is exactly as tall as the picker, on desktop and on a touch screen", () => {
		render(
			<ProgressBar
				progress={progress}
				unit="lines"
				onUnitChange={() => {}}
				lead={
					<ChapterChip model={piecesModel()} page={CH1} onOpen={() => {}} />
				}
			/>,
		);
		const heights = (el: Element) =>
			[...el.classList].filter((c) => /^(pointer-coarse:)?h-/.test(c)).sort();
		const picker = screen.getByRole("combobox");
		expect(heights(picker)).toEqual(CHIP_HEIGHT.split(" ").sort());
		expect(heights(screen.getByTestId("chapter-chip"))).toEqual(
			heights(picker),
		);
		// Nothing taller, nor any vertical padding or margin, around it.
		expect(screen.getByTestId("chapter-chip").className).not.toMatch(
			/(^| )(py|my|pt|pb|min-h)-/,
		);
	});

	it("a long title gives way before the bar wraps: the chip fills its slot of one width per breakpoint and truncates, and its group may shrink", () => {
		render(
			<ProgressBar
				progress={progress}
				unit="lines"
				onUnitChange={() => {}}
				lead={
					<ChapterChip
						model={piecesModel({
							ch1: { title: "A very long title ".repeat(8) },
						})}
						page={CH1}
						onOpen={() => {}}
					/>
				}
			/>,
		);
		// The measured check (one row at 640 to 800 px) is Task 10's e2e.
		const group = screen.getByTestId("progress-bar-picker");
		expect(group).toHaveClass("shrink", "min-w-0");
		expect(group).not.toHaveClass("shrink-0");
		const chip = screen.getByTestId("chapter-chip");
		// One slot width per breakpoint (the number's on a phone, the cap
		// from sm up), whatever the title: nothing on the bar moves.
		expect(chip.parentElement).toHaveClass(
			"w-20",
			"shrink-0",
			"sm:w-[min(16rem,20vw)]",
		);
		expect(chip).toHaveClass("w-full", "min-w-0");
		expect(screen.getByTestId("chapter-chip-title")).toHaveClass(
			"truncate",
			"min-w-0",
		);
	});

	it("without a lead, the group is the picker alone", () => {
		render(
			<ProgressBar progress={progress} unit="lines" onUnitChange={() => {}} />,
		);
		expect(screen.getByTestId("progress-bar-picker").children).toHaveLength(1);
	});
});
