// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { advanced } from "../viewSettings";
import { FileChapterChips } from "./FileChapterChips";
import { MoveToChapter } from "./MoveToChapter";
import { type SplitModel, splitModel } from "./model";
import { split } from "./modelFixture";
import {
	CH1,
	CH2,
	piecesChapters,
	piecesFiles,
	piecesModel,
} from "./piecesFixture";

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

	it("the move gone while the list is open (Advanced Features off): the list closes, and doesn't come back with the move", async () => {
		advanced.set(true);
		renderChips();
		await userEvent.click(
			screen.getByRole("button", { name: /Move to another chapter$/ }),
		);
		expect(screen.getByTestId("move-to-chapter-list")).toBeInTheDocument();
		act(() => advanced.set(false));
		expect(screen.queryByTestId("move-to-chapter-list")).toBeNull();
		act(() => advanced.set(true));
		expect(screen.queryByTestId("move-to-chapter-list")).toBeNull();
		expect(
			screen.getByRole("button", { name: /Move to another chapter$/ }),
		).toHaveAttribute("aria-expanded", "false");
	});

	it("another chip of the same file moves the open list under it; the same chip closes it", async () => {
		advanced.set(true);
		renderAll([0]);
		const [one, two] = chipsOf(0);
		await userEvent.click(one);
		expect(one).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(two);
		expect(screen.getAllByTestId("move-to-chapter-list")).toHaveLength(1);
		expect(two).toHaveAttribute("aria-expanded", "true");
		expect(one).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(two);
		expect(screen.queryByTestId("move-to-chapter-list")).toBeNull();
	});

	it("another file's chip pressed while one file's list is open: that list closes, the other's opens with focus in it", async () => {
		advanced.set(true);
		renderAll([0, 2]);
		const [a] = chipsOf(0);
		const [b] = chipsOf(2);
		const user = userEvent.setup();
		await user.click(a);
		// The press on the other file's chip closes this file's list at once.
		await user.pointer({ keys: "[MouseLeft>]", target: b });
		expect(screen.queryByTestId("move-to-chapter-list")).toBeNull();
		await user.pointer({ keys: "[/MouseLeft]", target: b });
		const lists = screen.getAllByTestId("move-to-chapter-list");
		expect(lists).toHaveLength(1);
		expect(a).toHaveAttribute("aria-expanded", "false");
		expect(b).toHaveAttribute("aria-expanded", "true");
		expect(lists[0]?.contains(document.activeElement)).toBe(true);
	});

	it("focus moved to another file's chip while one file's list is open: the list closes and leaves focus there", async () => {
		advanced.set(true);
		renderAll([0, 2]);
		const [a] = chipsOf(0);
		const [b] = chipsOf(2);
		await userEvent.click(a);
		expect(screen.getByTestId("move-to-chapter-list")).toBeInTheDocument();
		act(() => b.focus());
		expect(screen.queryByTestId("move-to-chapter-list")).toBeNull();
		expect(document.activeElement).toBe(b);
	});

	it("focus goes back to the chip as the list closes, and to the card's first chip when that chip leaves after", async () => {
		advanced.set(true);
		const { rerender } = renderAll([0]);
		const [one] = chipsOf(0);
		await userEvent.click(one);
		expect(
			within(screen.getByTestId("move-to-chapter-list")).getAllByRole(
				"button",
			)[0],
		).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByTestId("move-to-chapter-list")).toBeNull();
		expect(document.activeElement).toBe(one);
		// The split read again: the file is no longer in chapter 1.
		rerender(allTree([0], withoutCh1()));
		const left = chipsOf(0);
		expect(left.map((c) => c.getAttribute("data-chapter"))).not.toContain(CH1);
		expect(document.activeElement).toBe(left[0]);
	});
});

/** All, the files at `indexes` each in a card, their chips from `chips` (the split as read). */
function allTree(indexes: number[], chips: SplitModel = piecesModel()) {
	const model = piecesModel();
	const files = piecesFiles();
	return (
		<QueryClientProvider client={new QueryClient()}>
			{indexes.map((i) => (
				<section key={i} data-card={`f${i}`} data-testid={`card-${i}`}>
					<header>
						<MoveToChapter
							model={model}
							file={files[i] as (typeof files)[number]}
							page={null}
							head="abc"
							readOnly={false}
						>
							{(move) => (
								<FileChapterChips
									index={i}
									part={null}
									model={chips}
									move={move}
								/>
							)}
						</MoveToChapter>
					</header>
				</section>
			))}
		</QueryClientProvider>
	);
}

function renderAll(indexes: number[]) {
	return render(allTree(indexes));
}

/** A card's chips (a test asks only for as many as the card has). */
const chipsOf = (index: number) =>
	within(screen.getByTestId(`card-${index}`)).getAllByTestId(
		"file-chapter-chip",
	) as [HTMLElement, HTMLElement, ...HTMLElement[]];

/** The pieces' split with chapter 1 holding nothing of src/api.ts (its lines Unplaced). */
function withoutCh1(): SplitModel {
	const chapters = piecesChapters();
	const [ch1, ...rest] = chapters;
	if (!ch1) throw new Error("no chapter 1");
	return splitModel(split([{ ...ch1, files: [] }, ...rest]), piecesFiles());
}
