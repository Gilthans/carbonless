// @vitest-environment jsdom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOVER_DELAY_MS } from "../Tooltip";
import { ChapterOutline } from "./ChapterOutline";
import { pageSections } from "./model";
import { pageCards, partCard } from "./pageCards";
import { CH1, CH2, piecesFiles, piecesModel } from "./piecesFixture";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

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
		expect(sections.map((s) => s.getAttribute("aria-label"))).toEqual([
			"1 Routes, 0% reviewed",
			"1.1 Tools, reviewed",
		]);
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

	it("a row whose change is the base's has its kind muted and named so, never the author's red (CAR-565)", () => {
		const [section] = pageSections(piecesModel(), CH2);
		const [first] = section?.parts ?? [];
		if (!section || !first) throw new Error("no part");
		const deleted = {
			...first,
			counted: { ...first.counted, status: "deleted" as const },
		};
		const kindOf = (byBase?: true) => {
			const parts = [{ ...deleted, ...(byBase ? { byBase } : {}) }];
			render(
				<ChapterOutline
					sections={[{ ...section, parts }]}
					current={undefined}
					unit="lines"
					onPick={() => {}}
				/>,
			);
			const icon = screen.getByTestId("change-kind");
			const row = screen.getByTestId("chapter-outline-file");
			const said = [
				icon.getAttribute("aria-label"),
				icon.className,
				row.getAttribute("aria-label"),
				row.title,
			] as const;
			cleanup();
			return said;
		};
		const [own, ownClass, ownRow, ownTip] = kindOf();
		expect(own).toBe("Deleted");
		expect(ownClass).toContain("text-bad");
		expect(ownRow).not.toContain("by the base");
		expect(ownTip).not.toContain("by the base");
		const [based, basedClass, basedRow, basedTip] = kindOf(true);
		expect(based).toBe("Deleted by the base");
		expect(basedClass).toContain("text-muted");
		expect(basedClass).not.toContain("text-bad");
		expect(basedRow).toContain(", Deleted by the base, ");
		expect(basedTip).toContain("Deleted by the base");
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

	it("a title holding HTML is text in a section's row that picks the section: no element from it, its characters in the name", () => {
		for (const title of ["<b>x</b>", "<img src=x onerror=alert(1)>"]) {
			const model = piecesModel({ ch1: { title } });
			const { container, unmount } = render(
				<ChapterOutline
					sections={pageSections(model, CH1)}
					current={undefined}
					unit="lines"
					onPick={() => {}}
					folds={{ folded: () => false, toggle: () => {} }}
					onSection={() => {}}
				/>,
			);
			expect(container.querySelector("b, img")).toBeNull();
			const row = screen.getAllByTestId(
				"chapter-outline-section",
			)[0] as HTMLElement;
			expect(row.getAttribute("aria-label")).toContain(title);
			expect(within(row).getByText(title)).toBeInTheDocument();
			unmount();
		}
	});

	it("a file's row: its kind of change, its name and its +added −removed in this chapter; a section's row its own +/−", () => {
		const model = piecesModel();
		render(
			<ChapterOutline
				sections={pageSections(model, CH2)}
				current={undefined}
				unit="lines"
				onPick={() => {}}
			/>,
		);
		const [api, ui] = screen.getAllByTestId("chapter-outline-file");
		// src/api.ts in chapter 2: its k2 piece, 2 removed and 3 added.
		expect(
			within(api as HTMLElement).getByTestId("change-kind"),
		).toHaveAttribute("data-kind", "modified");
		expect(
			within(api as HTMLElement).getByTestId("change-count"),
		).toHaveTextContent("+3 −2");
		expect(api).toHaveTextContent("api.ts");
		expect(
			within(ui as HTMLElement).getByTestId("change-count"),
		).toHaveTextContent("+6 −0");
		const [section] = screen.getAllByTestId("chapter-outline-section");
		expect(
			within(section as HTMLElement).getByTestId("change-count"),
		).toHaveTextContent("+9 −2");
	});

	it("a section's chevron folds its files and unfolds them; folding marks nothing", async () => {
		const model = piecesModel();
		const onPick = vi.fn();
		render(
			<ChapterOutline
				sections={pageSections(model, CH1)}
				current={undefined}
				unit="lines"
				onPick={onPick}
			/>,
		);
		const [routes, tools] = screen.getAllByTestId("chapter-outline-section");
		expect(routes).toHaveAttribute("aria-expanded", "true");
		expect(screen.getAllByTestId("chapter-outline-file")).toHaveLength(2);
		await userEvent.click(routes as HTMLElement);
		expect(routes).toHaveAttribute("aria-expanded", "false");
		expect(tools).toHaveAttribute("aria-expanded", "true");
		expect(
			screen
				.getAllByTestId("chapter-outline-file")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual(["src/api.test.ts, 4 lines here, a test, 0% reviewed"]);
		await userEvent.click(routes as HTMLElement);
		expect(screen.getAllByTestId("chapter-outline-file")).toHaveLength(2);
		expect(onPick).not.toHaveBeenCalled();
	});

	it("the fold is kept as the tree keeps a folder's: remembered under its key", async () => {
		const model = piecesModel();
		const key = "crb:folds:test/outline#1:chapters";
		localStorage.removeItem(key);
		const outline = () => (
			<ChapterOutline
				sections={pageSections(model, CH1)}
				current={undefined}
				unit="lines"
				onPick={() => {}}
				foldKey={key}
			/>
		);
		render(outline());
		await userEvent.click(
			screen.getAllByTestId("chapter-outline-section")[0] as HTMLElement,
		);
		cleanup();
		render(outline());
		expect(screen.getAllByTestId("chapter-outline-section")[0]).toHaveAttribute(
			"aria-expanded",
			"false",
		);
		localStorage.removeItem(key);
	});

	it("the flask and the scissors in a row have tooltips", () => {
		vi.useFakeTimers();
		const model = piecesModel();
		render(
			<ChapterOutline
				sections={pageSections(model, CH1)}
				current={undefined}
				unit="lines"
				onPick={() => {}}
			/>,
		);
		fireEvent.mouseEnter(screen.getByRole("img", { name: "A test" }));
		act(() => vi.advanceTimersByTime(HOVER_DELAY_MS * 2));
		expect(shownTip()).toHaveTextContent("A test");
		fireEvent.mouseLeave(screen.getByRole("img", { name: "A test" }));
		act(() => vi.advanceTimersByTime(HOVER_DELAY_MS * 2));
		const cut = screen.getByRole("img", { name: /^Cut/ });
		fireEvent.mouseEnter(cut);
		act(() => vi.advanceTimersByTime(HOVER_DELAY_MS * 2));
		expect(shownTip()).toHaveTextContent(
			"Cut: the rest of this file is in another chapter",
		);
	});

	it("with the page's folds: a section folds through them, its row picks the section, and folding marks nothing", async () => {
		const model = piecesModel();
		const [routes, tools] = pageSections(model, CH1);
		const folded = new Set<string>([tools?.id ?? ""]);
		const toggle = vi.fn();
		const onSection = vi.fn();
		const onPick = vi.fn();
		render(
			<ChapterOutline
				sections={pageSections(model, CH1)}
				current={undefined}
				unit="lines"
				onPick={onPick}
				folds={{ folded: (s) => folded.has(s), toggle }}
				onSection={onSection}
			/>,
		);
		const folds = screen.getAllByTestId("chapter-outline-fold");
		expect(folds.map((b) => b.getAttribute("aria-expanded"))).toEqual([
			"true",
			"false",
		]);
		expect(folds[1]).toHaveAccessibleName("Unfold 1.1 Tools");
		// The folded section's files aren't listed.
		expect(
			screen
				.getAllByTestId("chapter-outline-file")
				.map((b) => b.getAttribute("aria-label")),
		).toEqual([expect.stringMatching(/^src\/api\.ts, /)]);
		await userEvent.click(folds[0] as HTMLElement);
		expect(toggle).toHaveBeenCalledWith(routes?.id);
		await userEvent.click(
			screen.getAllByTestId("chapter-outline-section")[1] as HTMLElement,
		);
		expect(onSection).toHaveBeenCalledWith(tools?.id);
		expect(onPick).not.toHaveBeenCalled();
	});

	it("uses pageCards' own card ids", () => {
		const model = piecesModel();
		const ids = pageCards(model, CH1, piecesFiles()).cards.map((c) => c.id);
		const sections = pageSections(model, CH1);
		expect(
			sections.flatMap((s) => s.parts.map((p) => partCard(s.id, p.index))),
		).toEqual(ids);
	});
});

/** The tooltip on show (each trigger keeps its own, hidden until shown). */
const shownTip = () =>
	screen
		.getAllByRole("tooltip", { hidden: true })
		.find((t) => !t.hasAttribute("hidden"));
