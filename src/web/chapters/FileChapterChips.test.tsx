// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileChapterChips } from "./FileChapterChips";
import type { ChipMove } from "./MoveToChapter";
import { type FilePart, UNPLACED } from "./model";
import { CH1, CH2, piecesModel, SUB } from "./piecesFixture";

afterEach(cleanup);

const partOf = (
	model: ReturnType<typeof piecesModel>,
	index: number,
	chapter: string,
) => model.partsOf(index).find((p) => p.chapter === chapter) as FilePart;

describe("FileChapterChips", () => {
	it("on a chapter's page, a cut file, no move: the scissors and its other chapters, as labels", () => {
		const model = piecesModel();
		render(
			<FileChapterChips index={0} part={partOf(model, 0, CH1)} model={model} />,
		);
		expect(screen.getByTestId("file-chapter-cut")).toBeInTheDocument();
		const chip = screen.getByRole("img", {
			name: "2 Panel, 0% reviewed: 5 lines of this file",
		});
		expect(chip).toHaveTextContent(/^2$/);
		expect(chip).not.toHaveClass("hover:border-accent");
		expect(screen.queryByRole("button")).toBeNull();
		expect(screen.queryByTestId("file-chapter-test")).toBeNull();
	});

	it("on a chapter's page, a cut file, with a move: each chip opens the move list from itself", async () => {
		const model = piecesModel();
		const move = chipMove();
		render(
			<FileChapterChips
				index={0}
				part={partOf(model, 0, CH1)}
				model={model}
				move={move}
			/>,
		);
		const chip = screen.getByRole("button", {
			name: "2 Panel, 0% reviewed: 5 lines of this file · Move to another chapter",
		});
		expect(chip).toHaveAttribute("aria-haspopup", "dialog");
		expect(chip).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(chip);
		expect(move.toggle).toHaveBeenCalledWith(CH2, chip);
		// The part is cut: no chip of its own (the others' open the list).
		expect(screen.getAllByTestId("file-chapter-chip")).toHaveLength(1);
	});

	it("while the move is out the chip it was opened from holds the spinner over its face", () => {
		const model = piecesModel();
		render(
			<FileChapterChips
				index={0}
				part={null}
				model={model}
				move={chipMove({ active: CH2, pending: true })}
			/>,
		);
		const [one, two] = screen.getAllByTestId("file-chapter-chip");
		expect(two).toHaveAttribute("aria-busy", "true");
		expect(two?.querySelector("[role=status]")).toHaveAccessibleName("Moving");
		expect(one).not.toHaveAttribute("aria-busy");
		expect(one?.querySelector("[role=status]")).toBeNull();
	});

	it("the scissors have the mockup's tooltip: where the rest of the file is", () => {
		const model = piecesModel();
		render(
			<FileChapterChips index={0} part={partOf(model, 0, CH1)} model={model} />,
		);
		const scissors = screen.getByRole("img", {
			name: "Cut: The rest of this file is in 2",
		});
		act(() => scissors.focus());
		expect(shownTip()).toHaveTextContent("The rest of this file is in 2");
	});

	it("on a chapter's page, a test whole in it: the flask, no scissors", () => {
		const model = piecesModel();
		render(
			<FileChapterChips index={1} part={partOf(model, 1, SUB)} model={model} />,
		);
		expect(screen.getByRole("img", { name: "A test" })).toBeInTheDocument();
		expect(screen.queryByTestId("file-chapter-cut")).toBeNull();
	});

	it("on a chapter's page, a file whole in it and no test, no move: nothing", () => {
		const model = piecesModel();
		const { container } = render(
			<FileChapterChips index={2} part={partOf(model, 2, CH2)} model={model} />,
		);
		expect(container).toBeEmptyDOMElement();
	});

	it("on a chapter's page, a file whole in it, with a move: its own chapter's chip opens the list", async () => {
		const model = piecesModel();
		const move = chipMove();
		render(
			<FileChapterChips
				index={2}
				part={partOf(model, 2, CH2)}
				model={model}
				move={move}
			/>,
		);
		const chip = screen.getByRole("button", {
			name: "2 Panel, 0% reviewed: 6 lines of this file · Move to another chapter",
		});
		expect(chip).toHaveTextContent(/^2$/);
		await userEvent.click(chip);
		expect(move.toggle).toHaveBeenCalledWith(CH2, chip);
	});

	it("a test whole in a subchapter, with a move: the flask and its own chip", () => {
		const model = piecesModel();
		render(
			<FileChapterChips
				index={1}
				part={partOf(model, 1, SUB)}
				model={model}
				move={chipMove()}
			/>,
		);
		expect(screen.getByRole("img", { name: "A test" })).toBeInTheDocument();
		expect(
			screen.getByRole("button", {
				name: /^1\.1 Tools, .*Move to another chapter$/,
			}),
		).toHaveTextContent("1.1");
	});

	it("on All: the file's chapters; with a move a subchapter's chip opens the list from it", async () => {
		const model = piecesModel();
		const move = chipMove();
		const { rerender } = render(
			<FileChapterChips index={0} part={null} model={model} />,
		);
		expect(
			screen.getAllByTestId("file-chapter-chip").map((c) => c.textContent),
		).toEqual(["1", "2"]);
		expect(screen.queryByRole("button")).toBeNull();
		rerender(
			<FileChapterChips index={1} part={null} model={model} move={move} />,
		);
		await userEvent.click(screen.getByRole("button", { name: /^1\.1 Tools/ }));
		expect(move.toggle).toHaveBeenCalledWith(SUB, expect.any(HTMLElement));
	});

	it("on All: Unplaced in the warning colour, also for a file-level change alone; with a move it opens the list too", async () => {
		const model = piecesModel();
		const move = chipMove();
		const { rerender } = render(
			<FileChapterChips index={3} part={null} model={model} />,
		);
		expect(
			screen.getByRole("img", {
				name: "Unplaced, 0% reviewed: 0 lines of this file",
			}),
		).toHaveClass("text-warn");
		rerender(
			<FileChapterChips index={3} part={null} model={model} move={move} />,
		);
		const chip = screen.getByRole("button", {
			name: "Unplaced, 0% reviewed: 0 lines of this file · Move to another chapter",
		});
		expect(chip).toHaveClass("text-warn");
		await userEvent.click(chip);
		expect(move.toggle).toHaveBeenCalledWith(UNPLACED, chip);
	});

	it("a title holding HTML is text", () => {
		const model = piecesModel({
			ch1: { number: undefined, title: "<img src=x>" },
		});
		const { container } = render(
			<FileChapterChips index={0} part={null} model={model} />,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getAllByTestId("file-chapter-chip")[0]).toHaveTextContent(
			"<img src=x>",
		);
	});
});

/** A move as MoveToChapter gives it, its toggle a spy. */
function chipMove(over: Partial<ChipMove> = {}) {
	return {
		owner: "m1",
		active: null,
		open: false,
		pending: false,
		toggle: vi.fn<ChipMove["toggle"]>(),
		...over,
	};
}

/** The tooltip on show (each trigger keeps its own, hidden until shown). */
const shownTip = () =>
	screen
		.getAllByRole("tooltip", { hidden: true })
		.find((t) => !t.hasAttribute("hidden"));
