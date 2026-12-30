// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { advanced } from "../viewSettings";
import { FileChapterChips } from "./FileChapterChips";
import { MoveToChapter } from "./MoveToChapter";
import { CH2, piecesFiles, piecesModel } from "./piecesFixture";

afterEach(() => {
	cleanup();
	advanced.set(false);
});

/** src/ui.ts (whole in chapter 2) on chapter 2's page, its chips given the move. */
function renderChips(readOnly = false) {
	const model = piecesModel();
	const file = piecesFiles()[2];
	if (!file) throw new Error("no file");
	const part = model.partsOf(2).find((p) => p.chapter === CH2) ?? null;
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<MoveToChapter
				model={model}
				file={file}
				page={CH2}
				head="abc"
				readOnly={readOnly}
			>
				{(move) => (
					<FileChapterChips index={2} part={part} model={model} move={move} />
				)}
			</MoveToChapter>
		</QueryClientProvider>,
	);
}

describe("MoveToChapter (a file's chips open it)", () => {
	it("Advanced Features off: no move, so the chips are labels and a whole file shows none", () => {
		const { container } = renderChips();
		expect(screen.queryByRole("button")).toBeNull();
		expect(container).toBeEmptyDOMElement();
	});

	it("Advanced Features on: the file's own chip opens the list titled Move to another chapter, under it", async () => {
		advanced.set(true);
		renderChips();
		const chip = screen.getByRole("button", {
			name: /Move to another chapter$/,
		});
		await userEvent.click(chip);
		const list = screen.getByTestId("move-to-chapter-list");
		expect(list).toHaveAccessibleName("Move to another chapter");
		expect(screen.getByTestId("move-to-chapter-title")).toHaveTextContent(
			"Move to another chapter",
		);
		expect(chip).toHaveAttribute("aria-expanded", "true");
		// The chapter the file is in shows and can't be picked.
		expect(
			screen.getByRole("button", { name: "2 Panel, here" }),
		).toBeDisabled();
		// A second press closes it.
		await userEvent.click(chip);
		expect(screen.queryByTestId("move-to-chapter-list")).toBeNull();
	});

	it("a review that takes no writes: labels, Advanced Features on or not", () => {
		advanced.set(true);
		const { container } = renderChips(true);
		expect(screen.queryByRole("button")).toBeNull();
		expect(container).toBeEmptyDOMElement();
	});
});
