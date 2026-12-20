// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileChapterChips } from "./FileChapterChips";
import { type FilePart, UNPLACED } from "./model";
import { CH1, CH2, piecesModel, SUB } from "./piecesFixture";

afterEach(cleanup);

const partOf = (
	model: ReturnType<typeof piecesModel>,
	index: number,
	chapter: string,
) => model.partsOf(index).find((p) => p.chapter === chapter) as FilePart;

describe("FileChapterChips", () => {
	it("on a chapter's page, a cut file: the scissors and its other chapters, each opening that chapter", async () => {
		const model = piecesModel();
		const onPage = vi.fn();
		render(
			<FileChapterChips
				index={0}
				part={partOf(model, 0, CH1)}
				model={model}
				onPage={onPage}
			/>,
		);
		expect(screen.getByTestId("file-chapter-cut")).toBeInTheDocument();
		const chip = screen.getByRole("button", {
			name: "2 Panel, 0% reviewed: 5 lines of this file",
		});
		expect(chip).toHaveTextContent(/^2$/);
		await userEvent.click(chip);
		expect(onPage).toHaveBeenCalledWith(CH2, undefined);
		expect(screen.queryByTestId("file-chapter-test")).toBeNull();
	});

	it("the scissors have the mockup's tooltip: where the rest of the file is", () => {
		const model = piecesModel();
		render(
			<FileChapterChips
				index={0}
				part={partOf(model, 0, CH1)}
				model={model}
				onPage={() => {}}
			/>,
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
			<FileChapterChips
				index={1}
				part={partOf(model, 1, SUB)}
				model={model}
				onPage={() => {}}
			/>,
		);
		expect(screen.getByRole("img", { name: "A test" })).toBeInTheDocument();
		expect(screen.queryByTestId("file-chapter-cut")).toBeNull();
	});

	it("on a chapter's page, a file whole in it and no test: nothing", () => {
		const model = piecesModel();
		const { container } = render(
			<FileChapterChips
				index={2}
				part={partOf(model, 2, CH2)}
				model={model}
				onPage={() => {}}
			/>,
		);
		expect(container).toBeEmptyDOMElement();
	});

	it("on All: the file's chapters, a subchapter opening its page at its section", async () => {
		const model = piecesModel();
		const onPage = vi.fn();
		const { rerender } = render(
			<FileChapterChips index={0} part={null} model={model} onPage={onPage} />,
		);
		expect(
			screen.getAllByTestId("file-chapter-chip").map((c) => c.textContent),
		).toEqual(["1", "2"]);
		rerender(
			<FileChapterChips index={1} part={null} model={model} onPage={onPage} />,
		);
		await userEvent.click(screen.getByRole("button", { name: /^1\.1 Tools/ }));
		expect(onPage).toHaveBeenCalledWith(CH1, SUB);
	});

	it("on All: Unplaced in the warning colour, also for a file-level change alone", async () => {
		const model = piecesModel();
		const onPage = vi.fn();
		render(
			<FileChapterChips index={3} part={null} model={model} onPage={onPage} />,
		);
		const chip = screen.getByRole("button", {
			name: "Unplaced, 0% reviewed: 0 lines of this file",
		});
		expect(chip).toHaveClass("text-warn");
		await userEvent.click(chip);
		expect(onPage).toHaveBeenCalledWith(UNPLACED, undefined);
	});

	it("a title holding HTML is text", () => {
		const model = piecesModel({
			ch1: { number: undefined, title: "<img src=x>" },
		});
		const { container } = render(
			<FileChapterChips
				index={0}
				part={null}
				model={model}
				onPage={() => {}}
			/>,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getAllByTestId("file-chapter-chip")[0]).toHaveTextContent(
			"<img src=x>",
		);
	});
});

/** The tooltip on show (each trigger keeps its own, hidden until shown). */
const shownTip = () =>
	screen
		.getAllByRole("tooltip", { hidden: true })
		.find((t) => !t.hasAttribute("hidden"));
