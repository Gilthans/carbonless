// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChapterOutline } from "./ChapterOutline";
import { pageSections } from "./model";
import { pageCards } from "./pageCards";
import { CH1, CH2, piecesFiles, piecesModel } from "./piecesFixture";

afterEach(cleanup);

describe("ChapterOutline", () => {
	it("lists the page's sections and their files in reading order, each with its lines here, a test's flask and a cut file's scissors", () => {
		const model = piecesModel({ reviewed: ["t1"] });
		render(
			<ChapterOutline
				sections={pageSections(model, CH1)}
				current={undefined}
				unit="lines"
				onPick={() => {}}
			/>,
		);
		const sections = screen.getAllByTestId("chapter-outline-section");
		expect(sections.map((s) => s.textContent)).toEqual(["1Routes", "1.1Tools"]);
		expect(
			screen
				.getAllByTestId("chapter-outline-file")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual([
			"src/api.ts, 10 lines here, cut, 0% reviewed",
			"src/api.test.ts, 4 lines here, a test, reviewed",
		]);
	});

	it("a file's row opens its card, the id pageCards gives it; the open card is marked", async () => {
		const model = piecesModel();
		const files = piecesFiles();
		const ids = pageCards(model, CH2, files).cards.map((c) => c.id);
		const onPick = vi.fn();
		render(
			<ChapterOutline
				sections={pageSections(model, CH2)}
				current={ids[1]}
				unit="lines"
				onPick={onPick}
			/>,
		);
		const rows = screen.getAllByTestId("chapter-outline-file");
		expect(rows[1]).toHaveAttribute("aria-current", "true");
		expect(rows[0]).not.toHaveAttribute("aria-current");
		await userEvent.click(rows[0] as HTMLElement);
		await userEvent.click(rows[1] as HTMLElement);
		expect(onPick.mock.calls.map((c) => c[0])).toEqual(ids);
	});

	it("a title holding HTML is text", () => {
		const model = piecesModel({ ch1: { title: "<img src=x>" } });
		const { container } = render(
			<ChapterOutline
				sections={pageSections(model, CH1)}
				current={undefined}
				unit="lines"
				onPick={() => {}}
			/>,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(
			within(
				screen.getAllByTestId("chapter-outline-section")[0] as HTMLElement,
			).getByText("<img src=x>"),
		).toBeInTheDocument();
	});
});
