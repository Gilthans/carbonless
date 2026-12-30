// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Progress } from "../../shared/types";
import { splitModel, UNPLACED } from "./model";
import { split } from "./modelFixture";
import {
	CH1,
	CH2,
	piecesChapters,
	piecesFiles,
	piecesModel,
} from "./piecesFixture";
import { Strip } from "./Strip";
import type { SinceModel } from "./sinceModel";
import { phone } from "./testMedia";
import type { ChaptersState } from "./useChapters";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function show(state: ChaptersState, page: string | null = null) {
	const onPage = vi.fn();
	const onList = vi.fn();
	const view = render(
		<Strip
			state={state}
			page={page}
			unit="lines"
			onPage={onPage}
			onList={onList}
		/>,
	);
	return { ...view, onPage, onList };
}

const ready = (
	opts: Parameters<typeof piecesModel>[0] = {},
	splitting = false,
): ChaptersState => ({ kind: "ready", model: piecesModel(opts), splitting });

describe("Strip", () => {
	it("draws nothing with no chapters, or with no split and no agent at work", () => {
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
		// No line count: the file it holds, as the bar says it (CAR-532).
		expect(unplaced).toHaveAccessibleName("Unplaced, 0% reviewed, 1 file left");
		expect(unplaced).toHaveAttribute("data-warn", "true");
		expect(unplaced.textContent).not.toMatch(/\d+ \/|^\D*0/);
		expect(
			within(unplaced).getByTestId("chapter-strip-hidden-left"),
		).toHaveTextContent("1 file left");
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
		// The tick, the number and its count: no title.
		expect(within(done).queryByTestId("chapter-strip-title")).toBeNull();
		expect(within(done).getByTestId("chapter-strip-tally")).toBeVisible();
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

	it("every chapter and All show reviewed of total in the bar's unit, as the bar writes it; a finished one keeps its tick and its count; the count is never truncated", () => {
		const view = show(ready(), CH2);
		const tally = (el: HTMLElement) =>
			within(el).getByTestId("chapter-strip-tally").textContent;
		const all = screen.getByTestId("chapter-strip-all");
		const [ch1, ch2] = screen.getAllByTestId("chapter-strip-item") as [
			HTMLElement,
			HTMLElement,
		];
		const model = piecesModel();
		const top = (i: number) => model.chapters[i]?.progress as Progress;
		const line = (p: Progress) =>
			`${p.lines.reviewed} / ${p.lines.total - p.lines.crossedOff}`;
		expect(tally(all)).toBe(line(model.all));
		// Not only the current one: every chapter.
		expect(tally(ch1)).toBe(line(top(0)));
		expect(tally(ch2)).toBe(line(top(1)));
		expect(within(ch1).getByTestId("chapter-strip-tally")).toHaveClass(
			"shrink-0",
		);
		expect(within(ch1).getByTestId("chapter-strip-title")).toHaveClass(
			"truncate",
		);
		// In the bar's unit: files.
		view.rerender(
			<Strip
				state={ready()}
				page={CH2}
				unit="files"
				onPage={vi.fn()}
				onList={vi.fn()}
			/>,
		);
		expect(tally(ch1)).toBe(
			`${top(0).files.reviewed} / ${top(0).files.total - top(0).files.crossedOff}`,
		);
		cleanup();
		show(ready({ reviewed: ["k1", "t1"] }), CH2);
		const done = screen.getByRole("button", { name: "1 Routes, reviewed" });
		expect(done).toHaveAttribute("data-done", "true");
		const n = piecesModel({ reviewed: ["k1", "t1"] }).chapters[0]?.progress
			.lines.total;
		expect(within(done).getByTestId("chapter-strip-tally")).toHaveTextContent(
			`${n} / ${n}`,
		);
	});

	it("every counted line read with a rename left: a chapter, Unplaced and All say the files left in place of the tally, never N / N (CAR-532)", async () => {
		// 12 lines all read, one rename (no lines) left unread.
		const hidden: Progress = {
			clusters: { total: 3, reviewed: 2, crossedOff: 0 },
			lines: { total: 12, reviewed: 12, crossedOff: 0 },
			files: { total: 2, reviewed: 1, crossedOff: 0, done: 1 },
		};
		const base = piecesModel();
		const model = {
			...base,
			all: hidden,
			chapters: base.chapters.map((c, i) =>
				i === 0 ? { ...c, progress: hidden } : c,
			),
			...(base.unplaced
				? { unplaced: { ...base.unplaced, progress: hidden } }
				: {}),
		};
		show({ kind: "ready", model, splitting: false }, CH2);
		const all = screen.getByTestId("chapter-strip-all");
		const [ch1] = screen.getAllByTestId("chapter-strip-item") as [HTMLElement];
		const unplaced = screen.getByTestId("chapter-strip-unplaced");
		for (const el of [all, ch1, unplaced]) {
			expect(within(el).queryByTestId("chapter-strip-tally")).toBeNull();
			expect(within(el).queryByTestId("chapter-strip-count")).toBeNull();
			expect(el.textContent).not.toMatch(/12 \/ 12/);
			expect(
				within(el).getByTestId("chapter-strip-hidden-left"),
			).toHaveTextContent("1 file left");
			expect(el.getAttribute("aria-label")).toMatch(/, 1 file left$/);
			expect(el).not.toHaveAttribute("data-done");
		}
		// The tip agrees with the name.
		const user = userEvent.setup();
		for (let i = 0; i < 10 && document.activeElement !== ch1; i++)
			await user.tab();
		expect(ch1).toHaveFocus();
		expect(
			document.querySelector('[role="tooltip"]:not([hidden])'),
		).toHaveTextContent("1 Routes · 1 file left");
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
		// Its number and its count, no title.
		expect(screen.getByRole("button", { name: /^2 Panel/ })).toHaveTextContent(
			/^2\d+ \/ \d+$/,
		);
		expect(screen.getByRole("button", { name: /^1 Routes/ })).toHaveTextContent(
			"1Routes",
		);
		// One row that scrolls sideways inside itself.
		expect(screen.getByTestId("chapter-strip")).toHaveClass("overflow-x-auto");
	});

	describe("the since view (CAR-538)", () => {
		/** `lines` new lines, `read` of them reviewed. */
		const prog = (lines: number, read = 0): Progress => ({
			clusters: {
				total: lines > 0 ? 1 : 0,
				reviewed: lines > 0 && read === lines ? 1 : 0,
				crossedOff: 0,
			},
			lines: { total: lines, reviewed: read, crossedOff: 0 },
			files: {
				total: lines > 0 ? 1 : 0,
				reviewed: 0,
				crossedOff: 0,
				done: 0,
			},
		});
		type Entry = { progress: Progress; emptied?: boolean };
		const fake = (per: Record<string, Entry>): SinceModel =>
			({
				progress: (id: string) => per[id]?.progress ?? prog(0),
				state: (id: string) =>
					(per[id]?.progress.lines.total ?? 0) > 0
						? "new"
						: per[id]?.emptied
							? "emptied"
							: "none",
				emptied: (id: string) => per[id]?.emptied === true,
			}) as unknown as SinceModel;
		const sinceState = (
			per: Record<string, Entry>,
			extra: Partial<Extract<ChaptersState, { kind: "ready" }>> = {},
		): ChaptersState => ({
			kind: "ready",
			model: piecesModel(),
			splitting: false,
			since: fake(per),
			sinceAt: { from: 1, to: 2 },
			...extra,
		});
		const names = () =>
			within(screen.getByTestId("chapter-strip"))
				.getAllByRole("button")
				.map((b) => b.getAttribute("aria-label"));
		const showSince = (
			state: ChaptersState,
			page: string | null = null,
			ignoreWs = false,
		) =>
			render(
				<Strip
					state={state}
					page={page}
					unit="lines"
					onPage={vi.fn()}
					all={prog(10)}
					ignoreWs={ignoreWs}
				/>,
			);

		it("each chapter counts what is left of what is new; nothing new is dimmed; no link to the full diff", () => {
			showSince(
				sinceState({
					[CH1]: { progress: prog(7) },
					[UNPLACED]: { progress: prog(3) },
				}),
			);
			expect(names()).toEqual([
				"All, 10 lines to read",
				"1 Routes, 7 lines to read",
				"2 Panel, nothing new since PS1",
				"Housekeeping, nothing new since PS1",
				"Unplaced, 3 lines to read",
			]);
			const [ch1, ch2] = screen.getAllByTestId("chapter-strip-item");
			expect(ch1).toHaveTextContent("7");
			expect(ch1).not.toHaveAttribute("data-done");
			expect(ch1).not.toHaveAttribute("data-dim");
			// Dimmed: no count, no tick, no meter that would read unfinished.
			expect(ch2).toHaveAttribute("data-dim", "true");
			expect(ch2).not.toHaveAttribute("data-done");
			expect(
				within(ch2 as HTMLElement).queryByTestId("chapter-strip-count"),
			).toBeNull();
			expect(
				(ch2 as HTMLElement).querySelector(
					'[role="meter"], [role="progressbar"]',
				),
			).toBeNull();
			expect(screen.queryByText("full diff only")).toBeNull();
		});

		it("reading the new lines brings the tick back", () => {
			showSince(sinceState({ [CH1]: { progress: prog(7, 7) } }));
			const [ch1] = screen.getAllByTestId("chapter-strip-item");
			expect(ch1).toHaveAttribute("data-done", "true");
			expect(
				within(ch1 as HTMLElement).queryByTestId("chapter-strip-count"),
			).toBeNull();
			// Its count stays: what is new, all read.
			expect(
				within(ch1 as HTMLElement).getByTestId("chapter-strip-tally"),
			).toHaveTextContent("7 / 7");
			expect(names()).toContain("1 Routes, reviewed");
		});

		it("every new line read with a rename left: the chapter, Unplaced and All say the files left, never a muted N / N or 0 lines to read (CAR-532)", () => {
			const hidden: Progress = {
				clusters: { total: 2, reviewed: 1, crossedOff: 0 },
				lines: { total: 7, reviewed: 7, crossedOff: 0 },
				files: { total: 2, reviewed: 1, crossedOff: 0, done: 1 },
			};
			render(
				<Strip
					state={sinceState({
						[CH1]: { progress: hidden },
						[UNPLACED]: { progress: hidden },
					})}
					page={null}
					unit="lines"
					onPage={vi.fn()}
					all={hidden}
				/>,
			);
			expect(names()).toEqual([
				"All, 1 file left",
				"1 Routes, 1 file left",
				"2 Panel, nothing new since PS1",
				"Housekeeping, nothing new since PS1",
				"Unplaced, 1 file left",
			]);
			const all = screen.getByTestId("chapter-strip-all");
			const [ch1] = screen.getAllByTestId("chapter-strip-item") as [
				HTMLElement,
			];
			const unplaced = screen.getByTestId("chapter-strip-unplaced");
			for (const el of [all, ch1, unplaced]) {
				expect(within(el).queryByTestId("chapter-strip-tally")).toBeNull();
				expect(el.textContent).not.toMatch(/7 \/ 7/);
				expect(
					within(el).getByTestId("chapter-strip-hidden-left"),
				).toHaveTextContent("1 file left");
				expect(el).not.toHaveAttribute("data-done");
			}
		});

		it("an emptied chapter is dimmed and struck, with its count until the removal is read", () => {
			const view = showSince(
				sinceState({ [CH2]: { progress: prog(4), emptied: true } }),
			);
			const ch2 = () =>
				screen.getAllByTestId("chapter-strip-item")[1] as HTMLElement;
			expect(ch2()).toHaveAttribute("data-dim", "true");
			expect(ch2()).not.toHaveAttribute("data-done");
			expect(within(ch2()).getByTestId("chapter-strip-title")).toHaveClass(
				"line-through",
			);
			expect(
				within(ch2()).getByTestId("chapter-strip-count"),
			).toHaveTextContent("4");
			expect(names()).toContain(
				"2 Panel, PS2 removed its lines, 4 lines to read",
			);
			view.rerender(
				<Strip
					state={sinceState({ [CH2]: { progress: prog(4, 4), emptied: true } })}
					page={null}
					unit="lines"
					onPage={vi.fn()}
					onList={vi.fn()}
				/>,
			);
			expect(within(ch2()).queryByTestId("chapter-strip-count")).toBeNull();
			expect(ch2()).not.toHaveAttribute("data-done");
			expect(names()).toContain("2 Panel, PS2 removed its lines");
		});

		it("on the full diff an emptied chapter is dimmed with No lines, never a tick", () => {
			const chapters = piecesChapters({}).map((c) =>
				c.id === CH2 ? { ...c, files: [], emptied: true as const } : c,
			);
			show({
				kind: "ready",
				model: splitModel(split(chapters), piecesFiles()),
				splitting: false,
			});
			const item = screen.getByRole("button", { name: "2 Panel, No lines" });
			expect(item).toHaveAttribute("data-dim", "true");
			expect(item).not.toHaveAttribute("data-done");
			expect(within(item).getByTestId("chapter-strip-title")).toHaveClass(
				"line-through",
			);
		});

		it("a failed compared split: Unplaced holds the pieces, an icon says why, and Retry asks again", async () => {
			const retry = vi.fn();
			showSince(
				sinceState(
					{ [UNPLACED]: { progress: prog(5) } },
					{ comparedFailed: retry },
				),
			);
			expect(screen.getByTestId("chapter-strip-unplaced")).toHaveTextContent(
				"5",
			);
			expect(
				screen.getByRole("img", { name: "PS1's chapters couldn't be read" }),
			).toBeInTheDocument();
			await userEvent.click(
				screen.getByRole("button", { name: "Retry PS1's chapters" }),
			);
			expect(retry).toHaveBeenCalledOnce();
		});

		it("a failed compared split: a chapter with nothing new on what could be read says it couldn't be read, never nothing new", () => {
			showSince(
				sinceState(
					{ [CH1]: { progress: prog(7) }, [UNPLACED]: { progress: prog(5) } },
					{ comparedFailed: vi.fn() },
				),
			);
			expect(names()).toEqual(
				expect.arrayContaining([
					"1 Routes, 7 lines to read",
					"2 Panel, PS1's chapters couldn't be read",
					"Housekeeping, PS1's chapters couldn't be read",
					"Unplaced, 5 lines to read",
				]),
			);
			expect(names().join()).not.toMatch(/nothing new/);
			const ch2 = screen.getAllByTestId("chapter-strip-item")[1] as HTMLElement;
			expect(ch2).not.toHaveAttribute("data-dim");
			expect(ch2).not.toHaveAttribute("data-done");
			expect(
				within(ch2).getByTestId("chapter-strip-item-failed"),
			).toBeInTheDocument();
		});

		it("Unplaced with nothing new is not in the strip", () => {
			showSince(sinceState({ [CH1]: { progress: prog(2) } }));
			expect(screen.queryByTestId("chapter-strip-unplaced")).toBeNull();
		});

		it("a title holding HTML is text in its name and tip", async () => {
			const model = piecesModel({
				ch1: { title: "<img src=x onerror=alert(1)>" },
			});
			showSince({
				...(sinceState({ [CH1]: { progress: prog(1) } }) as Extract<
					ChaptersState,
					{ kind: "ready" }
				>),
				model,
			});
			expect(document.querySelector("img")).toBeNull();
			expect(screen.getAllByTestId("chapter-strip-title")[0]).toHaveTextContent(
				"<img src=x onerror=alert(1)>",
			);
			expect(names()).toContain(
				"1 <img src=x onerror=alert(1)>, 1 line to read",
			);
			const user = userEvent.setup();
			await user.hover(
				screen.getAllByTestId("chapter-strip-item")[1] as HTMLElement,
			);
			expect(document.querySelector("img")).toBeNull();
		});

		it("has no chapter list button yet: never a dead press", () => {
			showSince(sinceState({ [CH1]: { progress: prog(7) } }));
			expect(screen.queryByRole("button", { name: "All chapters" })).toBeNull();
			// The book stays, as a picture: the row doesn't shift.
			expect(screen.getByTestId("chapter-strip").firstElementChild).toHaveClass(
				"w-10",
			);
		});

		it("with Ignore whitespace on, a chapter whose new lines are whitespace alone reads nothing new; off, its count is back", () => {
			const ws = {
				progress: (id: string, _u: unknown, ignoreWs: boolean) =>
					id === CH1 && !ignoreWs ? prog(2) : prog(0),
				state: (id: string) => (id === CH1 ? "new" : "none"),
				emptied: () => false,
			} as unknown as SinceModel;
			const view = showSince(sinceState({}, { since: ws }), null, true);
			const ch1 = () => screen.getAllByTestId("chapter-strip-item")[0];
			expect(names()).toContain("1 Routes, nothing new since PS1");
			expect(ch1()).toHaveAttribute("data-dim", "true");
			expect(ch1()).not.toHaveAttribute("data-done");
			expect(
				within(ch1() as HTMLElement).queryByTestId("chapter-strip-count"),
			).toBeNull();
			view.rerender(
				<Strip
					state={sinceState({}, { since: ws })}
					page={null}
					unit="lines"
					onPage={vi.fn()}
					all={prog(10)}
					ignoreWs={false}
				/>,
			);
			expect(names()).toContain("1 Routes, 2 lines to read");
			expect(
				within(ch1() as HTMLElement).getByTestId("chapter-strip-count"),
			).toHaveTextContent("2");
		});

		it("All's count while the since view's progress is on its way: a skeleton, never the full diff's numbers; then the count, in the same place", () => {
			const state = sinceState({ [CH1]: { progress: prog(7) } });
			const view = render(
				<Strip state={state} page={null} unit="lines" onPage={vi.fn()} />,
			);
			const all = screen.getByTestId("chapter-strip-all");
			expect(
				within(all).getByTestId("chapter-strip-tally-loading"),
			).toBeInTheDocument();
			expect(within(all).queryByTestId("chapter-strip-tally")).toBeNull();
			expect(within(all).queryByTestId("chapter-strip-count")).toBeNull();
			expect(all.textContent).not.toMatch(/\d/);
			view.rerender(
				<Strip
					state={state}
					page={null}
					unit="lines"
					onPage={vi.fn()}
					all={prog(10, 10)}
				/>,
			);
			expect(
				within(all).queryByTestId("chapter-strip-tally-loading"),
			).toBeNull();
			expect(within(all).getByTestId("chapter-strip-tally")).toHaveTextContent(
				"10 / 10",
			);
		});

		it("the failed answer: the error without Retry", () => {
			show({ kind: "failed" });
			expect(screen.getByRole("alert")).toHaveTextContent(
				"Chapters didn't load",
			);
			expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
		});
	});
});
