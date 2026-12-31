// @vitest-environment jsdom
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClusterState, FileView, ReviewThread } from "../../shared/types";
import { advanced } from "../viewSettings";
import { FileTree } from "./FileTree";

function file(
	index: number,
	path: string,
	states: ClusterState[],
	reason?: string,
): FileView {
	const clusters = states.map((state, i) => ({
		key: `${index}:${i}`,
		kind: "lines" as const,
		oldStart: 1,
		oldCount: 1,
		newStart: 1,
		newCount: 1,
		removed: ["a"],
		added: ["b"],
		lines: 2,
		state,
		...(state === "crossed-off" ? { reason } : {}),
	}));
	return {
		index,
		path,
		status: "modified",
		binary: false,
		submodule: false,
		additions: 3,
		deletions: 1,
		clusters,
		done: states.every((s) => s !== "unreviewed"),
		reviewed: states.every((s) => s === "reviewed"),
		crossedOff: states.every((s) => s === "crossed-off"),
	};
}

/** The row's mini bar (decorative: the numbers are in the row's name). */
const bar = (row: HTMLElement) =>
	row.querySelector<HTMLElement>('[data-testid="tree-meter"]') as HTMLElement;
/** The exact numbers, as they end the row's accessible name. */
const numbers = (row: HTMLElement) =>
	row.querySelector('[data-testid="tree-numbers"]')?.textContent;
/** No per-file progress icon (CAR-533): none named for a state, no glyph. */
const expectNoProgressIcon = (row: HTMLElement) => {
	for (const name of ["not started", "partly done", "done", "crossed off"]) {
		expect(within(row).queryByRole("img", { name })).toBeNull();
	}
	expect(row.textContent).not.toMatch(/[○◐✓⊘]/);
};
/** A meter part's width in percent. */
const part = (meter: HTMLElement, name: string) =>
	Number.parseFloat(
		meter.querySelector<HTMLElement>(`[data-part="${name}"]`)?.style.width ??
			"NaN",
	);

const files = [
	file(0, "src/a/deep/one.ts", ["reviewed", "unreviewed"]),
	file(1, "src/a/deep/two.ts", ["reviewed"]),
	file(2, "src/b.ts", ["unreviewed"]),
	file(3, "gen/api.g.cs", ["crossed-off", "crossed-off"], "generated"),
];

describe("FileTree", () => {
	afterEach(cleanup);

	it("a spinner over the tree while agent threads wait for their place, as while comments load", () => {
		const { rerender } = render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
				agentLoading
			/>,
		);
		const tree = screen.getByTestId("file-tree");
		expect(tree).toHaveAttribute("aria-busy", "true");
		expect(
			within(tree).getByRole("status", { name: "Placing agent threads" }),
		).toBeTruthy();
		rerender(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		expect(screen.getByTestId("file-tree")).not.toHaveAttribute("aria-busy");
	});

	it("tints finished rows green, crossed off ones too, and no others", () => {
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const row = (name: string) =>
			screen.getByRole("button", { name: new RegExp(name) });
		for (const name of ["two\\.ts", "api\\.g\\.cs"]) {
			expect(row(name), name).toHaveAttribute("data-finished");
			expect(row(name).className, name).toContain("bg-ok/8");
		}
		for (const name of ["one\\.ts", "b\\.ts"]) {
			expect(row(name), name).not.toHaveAttribute("data-finished");
			expect(row(name).className, name).not.toContain("bg-ok");
		}
		// The crossed-off file keeps its purple strike-through.
		expect(row("api\\.g\\.cs").querySelector("s")).not.toBeNull();
	});

	it("shows each file's find count and a folder's sum, hiding nothing", () => {
		const found = [
			file(0, "src/a.ts", ["unreviewed"]),
			file(1, "src/b.ts", ["unreviewed"]),
			file(2, "docs/c.md", ["unreviewed"]),
		];
		render(
			<FileTree
				files={found}
				unit="lines"
				current={null}
				onSelect={() => {}}
				find={{
					term: "save",
					counts: new Map([
						[0, 3],
						[2, 2],
					]),
					nameMarks: () => [],
					oldNameMarks: () => [],
				}}
			/>,
		);
		const row = (name: RegExp) => screen.getByRole("button", { name });
		expect(
			row(/a\.ts/).querySelector('[aria-label="3 matches"]'),
		).not.toBeNull();
		expect(row(/b\.ts/).querySelector('[data-testid="tree-find"]')).toBeNull();
		const chip = (folder: string) =>
			document
				.querySelector(`[data-folder="${folder}"]`)
				?.querySelector('[data-testid="tree-find"]');
		expect(chip("src")).toHaveTextContent("3");
		expect(chip("docs")).toHaveTextContent("2");
		expect(screen.getAllByRole("button", { name: /\.(ts|md)/ })).toHaveLength(
			3,
		);
	});

	it("says what a find count is in the row's tooltip, the term as text", async () => {
		const user = userEvent.setup();
		const found = [
			file(0, "src/a.ts", ["unreviewed"]),
			file(1, "src/b.ts", ["unreviewed"]),
			file(2, "src/c.ts", ["unreviewed"]),
		];
		render(
			<FileTree
				files={found}
				unit="lines"
				current={null}
				onSelect={() => {}}
				find={{
					term: "<b>save</b>",
					counts: new Map([
						[0, 3],
						[1, 1],
					]),
					nameMarks: () => [],
					oldNameMarks: () => [],
				}}
			/>,
		);
		const shown = () =>
			[...document.querySelectorAll('[role="tooltip"]')].filter(
				(t) => !t.hasAttribute("hidden"),
			);
		await user.hover(screen.getByRole("button", { name: /a\.ts/ }));
		await waitFor(() => expect(shown()).toHaveLength(1));
		expect(shown()[0]).toHaveTextContent("3 matches for “<b>save</b>”");
		expect(shown()[0]?.querySelector("b")).toBeNull();
		await user.hover(screen.getByRole("button", { name: /b\.ts/ }));
		await waitFor(() =>
			expect(shown()[0]).toHaveTextContent("1 match for “<b>save</b>”"),
		);
		// No hit, nothing said.
		await user.hover(screen.getByRole("button", { name: /c\.ts/ }));
		await waitFor(() => expect(shown()[0]).toHaveTextContent("c.ts"));
		expect(shown()[0]).not.toHaveTextContent("match");
		await user.hover(
			document.querySelector('[data-folder="src"]') as HTMLElement,
		);
		await waitFor(() =>
			expect(shown()[0]).toHaveTextContent(
				"4 matches for “<b>save</b>” in this folder",
			),
		);
		// The chip's own name stays short.
		expect(
			screen
				.getByRole("button", { name: /a\.ts/ })
				.querySelector('[data-testid="tree-find"]'),
		).toHaveAttribute("aria-label", "3 matches");
	});

	it("keeps the find chip outside the truncating name, a direct child of the row", () => {
		const found = [file(0, "src/a.ts", ["unreviewed"])];
		render(
			<FileTree
				files={found}
				unit="lines"
				current={null}
				onSelect={() => {}}
				find={{
					term: "save",
					counts: new Map([[0, 3]]),
					nameMarks: () => [],
					oldNameMarks: () => [],
				}}
			/>,
		);
		for (const [row, name] of [
			[screen.getByRole("button", { name: /a\.ts/ }), "a.ts"],
			[document.querySelector('[data-folder="src"]') as HTMLElement, "src"],
		] as const) {
			const chip = row.querySelector('[data-testid="tree-find"]');
			const label = row.querySelector('[data-testid="tree-name"]');
			expect(chip).not.toBeNull();
			expect(chip?.parentElement).toBe(row);
			expect(label?.contains(chip)).toBe(false);
			expect(label?.textContent).toBe(name);
		}
	});

	it("paints the find's marks on a file's name and a moved entry's old name", () => {
		const moved = {
			...file(0, "src/save.ts", ["unreviewed"]),
			status: "renamed" as const,
			oldPath: "old/keep.ts",
		};
		render(
			<FileTree
				files={[moved]}
				unit="lines"
				current={null}
				onSelect={() => {}}
				find={{
					term: "save",
					counts: new Map([[0, 2]]),
					nameMarks: () => [{ from: 0, to: 4, current: true }],
					oldNameMarks: () => [{ from: 0, to: 4, current: false }],
				}}
			/>,
		);
		const inRow = (row: Element | null) =>
			row?.querySelector('[data-testid="tree-name"]');
		const fileRow = screen.getByRole("button", { name: /save\.ts/ });
		expect(
			inRow(fileRow)?.querySelector("[data-find-current]"),
		).toHaveTextContent("save");
		const movedRow = document.querySelector('[data-moved="old/keep.ts"]');
		expect(
			inRow(movedRow)?.querySelector("[data-find-mark]"),
		).toHaveTextContent("keep");
	});

	it("nests files under folders, folders first, by name, with their status", () => {
		render(
			<FileTree files={files} unit="lines" current={2} onSelect={() => {}} />,
		);
		const tree = screen.getByTestId("file-tree");
		const folders = (name: string) =>
			within(tree).getAllByText(name, { selector: ":not([role=tooltip])" });
		expect(folders("src")).toHaveLength(1);
		expect(folders("a/deep")).toHaveLength(1);
		const items = within(tree)
			.getAllByRole("button")
			.filter((b) => !b.hasAttribute("aria-expanded"))
			.map((b) => b.textContent);
		expect(items.map((t) => t?.match(/one|two|b\.ts|api/)?.[0])).toEqual([
			"api",
			"one",
			"two",
			"b.ts",
		]);
		const one = within(tree).getByRole("button", { name: /one\.ts/ });
		expect(numbers(one)).toBe("2 of 4 lines reviewed");
		expect(one).not.toHaveTextContent("1 / 2");
		// No progress icon (CAR-533): the row's tint and meter carry it.
		const two = within(tree).getByRole("button", { name: /two\.ts/ });
		expectNoProgressIcon(one);
		expectNoProgressIcon(two);
		expect(one).not.toHaveAttribute("data-finished");
		expect(two).toHaveAttribute("data-finished", "true");
		expect(numbers(two)).toBe("2 of 2 lines reviewed");
		expect(within(tree).getByRole("button", { name: /b\.ts/ })).toHaveAttribute(
			"aria-current",
			"true",
		);
	});

	it("strikes crossed-off files through and tags them with the reason", () => {
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const gen = screen.getByRole("button", { name: /api\.g\.cs/ });
		expect(within(gen).getByText("api.g.cs").closest("s")).not.toBeNull();
		expect(gen).toHaveTextContent("generated");
		expectNoProgressIcon(gen);
	});

	it("shows progress as a mini bar with the exact numbers on hover and focus", () => {
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const row = screen.getByRole("button", { name: /one\.ts/ });
		expect(row).toHaveAccessibleName(/one\.ts.*2 of 4 lines reviewed$/);
		// No progressbar inside the button: the name carries the numbers.
		expect(within(row).queryByRole("progressbar")).toBeNull();
		const one = bar(row);
		expect(one).toHaveAttribute("aria-hidden", "true");
		expect(part(one, "reviewed")).toBe(50);
		const gen = screen.getByRole("button", { name: /api\.g\.cs/ });
		expect(numbers(gen)).toBe("crossed off");
		expect(part(bar(gen), "crossed-off")).toBe(100);
		// The bar is the row's last visible part, so bars line up down the tree.
		expect(row.lastElementChild).toBe(one);
	});

	it("shows the exact numbers in a tooltip on keyboard focus and hover", async () => {
		const user = userEvent.setup();
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		// Decorative for screen readers (the numbers are in the row's name),
		// so found by the DOM rather than by role.
		const shown = () =>
			[...document.querySelectorAll('[role="tooltip"]')].filter(
				(t) => !t.hasAttribute("hidden"),
			);
		expect(shown()).toHaveLength(0);
		// Past Fold all and Open all, then folders first, by name: gen, its
		// api.g.cs, src and a/deep.
		for (let i = 0; i < 7; i++) await user.tab();
		const first = screen.getByRole("button", { name: /one\.ts/ });
		expect(first).toHaveFocus();
		expect(shown()).toHaveLength(1);
		expect(shown()[0]).toHaveTextContent("2 of 4 lines reviewed");
		await user.tab();
		expect(screen.getByRole("button", { name: /two\.ts/ })).toHaveFocus();
		expect(shown()).toHaveLength(1);
		expect(shown()[0]).toHaveTextContent("2 of 2 lines reviewed");
		await user.keyboard("{Escape}");
		expect(shown()).toHaveLength(0);
		await user.click(document.body);
		await user.hover(screen.getByRole("button", { name: /api\.g\.cs/ }));
		await waitFor(() => expect(shown()).toHaveLength(1));
		expect(shown()[0]).toHaveTextContent(/crossed off/i);
	});

	it("never shows a file's bar full while anything in it is unreviewed", () => {
		const renamed: FileView = {
			...file(5, "docs/new.md", ["reviewed", "unreviewed"]),
		};
		const [edit, rename] = renamed.clusters as [
			FileView["clusters"][number],
			FileView["clusters"][number],
		];
		renamed.clusters = [edit, { ...rename, kind: "file", lines: 0 }];
		render(
			<FileTree
				files={[renamed]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const row = screen.getByRole("button", { name: /new\.md/ });
		expect(numbers(row)).toMatch(/a change without changed lines left/);
		expect(part(bar(row), "reviewed")).toBeLessThan(100);
	});

	it("shows the same change counts in every unit; only progress follows it", () => {
		const progress: Record<string, string> = {
			lines: "2 of 4 lines reviewed",
			files: "0 of 1 file reviewed",
		};
		const one = () => screen.getByRole("button", { name: /one\.ts/ });
		const { rerender } = render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		for (const unit of ["lines", "files"] as const) {
			rerender(
				<FileTree
					files={files}
					unit={unit}
					current={null}
					onSelect={() => {}}
				/>,
			);
			const lines = within(one()).getByRole("img", {
				name: "3 lines added, 1 deleted",
			});
			expect(lines).toHaveTextContent("+3 −1");
			// No cluster count (CAR-532).
			expect(within(one()).queryByRole("img", { name: /cluster/ })).toBeNull();
			expect(numbers(one())).toBe(progress[unit]);
		}
		expect(numbers(screen.getByRole("button", { name: /two\.ts/ }))).toBe(
			"done",
		);
	});

	it("describes a file without changed lines by its status in lines", () => {
		const rename: FileView = {
			...file(4, "docs/new.md", ["unreviewed"]),
			clusters: [
				{
					...(file(4, "x", ["unreviewed"])
						.clusters[0] as FileView["clusters"][number]),
					kind: "file",
					lines: 0,
				},
			],
		};
		render(
			<FileTree
				files={[rename]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const entry = screen.getByRole("button", { name: /new\.md/ });
		expect(numbers(entry)).toBe("not done");
		expect(part(bar(entry), "reviewed")).toBe(0);
	});

	it("selects a file", async () => {
		const onSelect = vi.fn();
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={onSelect}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: /two\.ts/ }));
		expect(onSelect).toHaveBeenCalledWith(1);
	});

	it("lists the since view's gone files in a section after the files: one deleted since as deleted, the base's muted and named so, each picked like any (CAR-565)", async () => {
		const onSelect = vi.fn();
		const deleted: FileView = {
			...file(10, "src/old/extra.go", ["unreviewed"]),
			status: "deleted",
			additions: 0,
			deletions: 2,
		};
		const base: FileView = {
			...file(11, "kb/head.go", ["unreviewed"]),
			status: "deleted",
			additions: 0,
			deletions: 1,
		};
		const { rerender } = render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={onSelect}
				sinceLoading
			/>,
		);
		// The answer on its way: a spinner over the tree, no section yet.
		const tree = screen.getByTestId("file-tree");
		expect(tree).toHaveAttribute("aria-busy", "true");
		expect(
			within(tree).getByRole("status", { name: "Computing what changed" }),
		).toBeTruthy();
		expect(screen.queryByTestId("tree-gone")).toBeNull();
		rerender(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={onSelect}
				gone={{
					files: [deleted, base],
					from: 5,
					base: (f) => f.index === 11,
				}}
			/>,
		);
		expect(screen.getByTestId("file-tree")).not.toHaveAttribute("aria-busy");
		const section = screen.getByTestId("tree-gone");
		expect(within(section).getByTestId("tree-gone-title")).toHaveTextContent(
			"Gone since PS5",
		);
		// After the files' rows: the tree's last rows are the section's.
		const names = (root: HTMLElement) =>
			within(root)
				.getAllByTestId("tree-name")
				.map((n) => n.textContent);
		const own = names(section);
		expect(own).toContain("extra.go");
		expect(own).toContain("head.go");
		expect(names(screen.getByTestId("file-tree")).slice(-own.length)).toEqual(
			own,
		);
		expect(names(screen.getByTestId("file-tree"))[0]).not.toBe(own[0]);
		const extra = within(section).getByRole("button", { name: /extra\.go/ });
		const kindOf = (row: HTMLElement) => within(row).getByTestId("change-kind");
		expect(kindOf(extra)).toHaveAttribute("data-kind", "deleted");
		expect(kindOf(extra)).toHaveAccessibleName("Deleted");
		expect(kindOf(extra)).toHaveClass("text-bad");
		expect(within(extra).getByTestId("change-count")).toHaveTextContent(
			"+0 −2",
		);
		const head = within(section).getByRole("button", { name: /head\.go/ });
		expect(kindOf(head)).toHaveAccessibleName("Deleted by the base");
		expect(kindOf(head)).toHaveClass("text-muted");
		expect(kindOf(head)).not.toHaveClass("text-bad");
		// Unreviewed: its meter isn't full.
		expect(numbers(extra)).not.toBe("done");
		await userEvent.click(extra);
		expect(onSelect).toHaveBeenCalledWith(10);
	});
});

describe("tooltip paths", () => {
	afterEach(cleanup);

	it("shows file and folder paths in tooltips in monospace, and none that repeats the title", async () => {
		render(
			<FileTree
				files={[
					file(0, "src/a/x.ts", ["unreviewed"]),
					file(1, "src/b/y.ts", []),
					file(2, "z.ts", ["unreviewed"]),
				]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const paths = async (row: HTMLElement) =>
			[...(await tipOf(row)).querySelectorAll("[data-tooltip-path]")].map(
				(el) => [el.textContent, el.tagName, el.className],
			);
		const mono = expect.stringContaining("font-mono");
		const folder = (path: string) =>
			document.querySelector(`[data-folder="${path}"]`) as HTMLElement;
		expect(await paths(folder("src/a"))).toEqual([["src/a", "CODE", mono]]);
		expect(await paths(screen.getByRole("button", { name: /x\.ts/ }))).toEqual([
			["src/a/x.ts", "CODE", mono],
		]);
		// A top-level folder and a root file: the path is the title.
		expect(await paths(folder("src"))).toEqual([]);
		expect(await paths(screen.getByRole("button", { name: /z\.ts/ }))).toEqual(
			[],
		);
	});
});

/** Focuses a row and returns its open tooltip (decorative: found by the DOM). */
async function tipOf(row: HTMLElement): Promise<HTMLElement> {
	act(() => row.focus());
	let tip: HTMLElement | null = null;
	await waitFor(() => {
		tip = document.querySelector<HTMLElement>('[role="tooltip"]:not([hidden])');
		expect(tip).not.toBeNull();
	});
	return tip as unknown as HTMLElement;
}

/** A tooltip's title, path and legend lines (kind and text, in order). */
function legendOf(tip: HTMLElement) {
	return {
		title: tip.querySelector("[data-tooltip-title]")?.textContent,
		lines: [...tip.querySelectorAll<HTMLElement>("[data-tooltip-line]")].map(
			(l) => [l.dataset.tooltipLine, l.textContent],
		),
	};
}

describe("tooltip legend", () => {
	afterEach(cleanup);

	const asked = {
		id: "A1",
		anchor: { subject: "file" as const, path: "src/busy.ts", commit: "h" },
		openedBy: "human" as const,
		at: "2026-11-07T10:00:00Z",
		messages: [],
		resolved: false,
		waiting: true,
		unread: false,
	};

	it("titles a busy file by its name and gives each indicator a line, in the row's order", async () => {
		render(
			<FileTree
				files={[
					file(0, "src/busy.ts", ["reviewed", "unreviewed"]),
					file(1, "src/plain.ts", ["unreviewed"]),
				]}
				unit="lines"
				current={0}
				onSelect={() => {}}
				threadsOf={threadsBy([thread("src/busy.ts", { yourTurn: true })])}
				agentThreadsOf={(f) => (f.path === asked.anchor.path ? [asked] : [])}
			/>,
		);
		const row = screen.getByRole("button", { name: /busy\.ts/ });
		const tip = await tipOf(row);
		const title = tip.querySelector("[data-tooltip-title]");
		expect(title?.className).toContain("font-semibold");
		expect(title?.className).toContain("font-mono");
		// The full path right under it.
		expect(title?.nextElementSibling?.textContent).toBe("src/busy.ts");
		expect(legendOf(tip)).toEqual({
			title: "busy.ts",
			lines: [
				["status", "Partly reviewed"],
				["change-kind", "Modified"],
				["mark", "In view"],
				["threads", "1 comment in this file, your turn"],
				["agent-threads", "1 agent thread in this file, 1 waiting"],
				["changes", "3 lines added, 1 deleted"],
				["progress", "2 of 4 lines reviewed"],
			],
		});
		// Each line's icon is the row's own: the yellow dot, the agent dot,
		// the counts and the meter. The row draws no status icon (CAR-533),
		// so the status line has none.
		const icon = (kind: string) =>
			tip.querySelector(`[data-tooltip-icon="${kind}"]`) as HTMLElement;
		expect(icon("status")).toBeEmptyDOMElement();
		expect(icon("threads").innerHTML).toContain("bg-warn");
		expect(icon("agent-threads").innerHTML).toContain("bg-agent-ink");
		expect(icon("changes").textContent).toContain("+3 −1");
		expect(
			icon("progress").querySelector('[data-part="reviewed"]'),
		).not.toBeNull();
		expect(icon("mark").innerHTML).toContain("border-accent");
		// The legend's copies take no test ids from the row.
		expect(tip.querySelector("[data-testid=tree-dot]")).toBeNull();
		expect(tip.querySelector("[data-testid=tree-threads]")).toBeNull();
		// The row's accessible name is unchanged: the tooltip adds nothing to it.
		expect(row).toHaveAccessibleName(
			"Modifiedbusy.ts1 comment in this file, your turn1 agent thread in this file, 1 waiting3 lines added, 1 deleted2 of 4 lines reviewed, in view",
		);
	});

	it("gives a plain file only the lines its row shows", async () => {
		render(
			<FileTree
				files={[file(0, "plain.ts", ["unreviewed"])]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const tip = await tipOf(screen.getByRole("button", { name: /plain\.ts/ }));
		expect(legendOf(tip)).toEqual({
			title: "plain.ts",
			lines: [
				["status", "Unreviewed"],
				["change-kind", "Modified"],
				["changes", "3 lines added, 1 deleted"],
				["progress", "0 of 2 lines reviewed"],
			],
		});
	});

	it("says a crossed-off file's reasons and a rename's old path", async () => {
		render(
			<FileTree
				files={[
					file(0, "gen/api.g.cs", ["crossed-off"], "generated"),
					{
						...file(1, "new/x.ts", ["reviewed"]),
						status: "renamed",
						oldPath: "old/x.ts",
					},
				]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const gen = legendOf(
			await tipOf(screen.getByRole("button", { name: /api\.g\.cs/ })),
		);
		// No meter line repeating "crossed off".
		expect(gen.lines).toEqual([
			["status", "Crossed off: generated"],
			["change-kind", "Modified"],
			["changes", "3 lines added, 1 deleted"],
		]);
		const moved = await tipOf(
			screen
				.getAllByRole("button", { name: /x\.ts/ })
				.find((b) => !b.hasAttribute("data-moved")) as HTMLElement,
		);
		expect(legendOf(moved).title).toBe("x.ts");
		expect(
			moved.querySelector("[data-tooltip-title]")?.nextElementSibling
				?.textContent,
		).toBe("old/x.ts → new/x.ts");
		expect(legendOf(moved).lines.slice(0, 2)).toEqual([
			["status", "Reviewed"],
			// The path line says where from: not repeated.
			["change-kind", "Renamed"],
		]);
	});

	it("titles a folder by its name with its path, marks, waiting threads and progress", async () => {
		const user = userEvent.setup();
		render(
			<FileTree
				files={[
					file(0, "src/a/x.ts", ["reviewed", "unreviewed"]),
					file(1, "src/a/y.ts", ["unreviewed"]),
				]}
				unit="lines"
				current={null}
				opened={0}
				onSelect={() => {}}
				threadsOf={threadsBy([thread("src/a/y.ts", { yourTurn: true })])}
			/>,
		);
		const folder = document.querySelector(
			'[data-folder="src/a"]',
		) as HTMLElement;
		// Folded: its waiting dot shows, so its line does too.
		await user.click(folder);
		const tip = await tipOf(folder);
		// A one-child chain shows as one folder, named by the chain.
		expect(legendOf(tip)).toEqual({
			title: "src/a",
			lines: [
				["mark", "Holds the opened file"],
				["threads", "1 thread waits on you"],
				["changes", "6 lines added, 2 deleted"],
				["progress", "2 / 6 lines · 2 files left"],
			],
		});
		// Its path is its title: no path line.
		expect(tip.querySelector("[data-tooltip-path]")).toBeNull();
	});

	it("titles a moved-away entry by its old name and says where it went", async () => {
		render(
			<FileTree
				files={[
					{
						...file(0, "new/x.ts", ["unreviewed"]),
						status: "renamed",
						oldPath: "old/x.ts",
					},
				]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const entry = document.querySelector(
			'[data-moved="old/x.ts"]',
		) as HTMLElement;
		const tip = await tipOf(entry);
		expect(legendOf(tip)).toEqual({
			title: "x.ts",
			lines: [["moved", "Moved to new/x.ts"]],
		});
		expect(
			tip
				.querySelector('[data-tooltip-icon="moved"] svg')
				?.getAttribute("class"),
		).toContain("text-bad");
		// The old folder, only old paths inside: moved away.
		const ghost = await tipOf(
			document.querySelector('[data-folder="old"]') as HTMLElement,
		);
		expect(legendOf(ghost).lines).toEqual([["moved", "Moved away"]]);
	});

	it("says only what a done file's status doesn't: how much was crossed off", async () => {
		// In files its progress is "done · 2 crossed off": "done" is the status line's.
		render(
			<FileTree
				files={[
					file(0, "a/part.ts", ["reviewed", "crossed-off", "crossed-off"], "x"),
				]}
				unit="files"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const tip = await tipOf(screen.getByRole("button", { name: /part\.ts/ }));
		const lines = legendOf(tip).lines;
		expect(lines[0]).toEqual(["status", "Reviewed"]);
		expect(lines.at(-1)).toEqual(["progress", "4 lines crossed off"]);
	});

	it("renders names and paths with markup as text", async () => {
		const evil = "src/<img src=x onerror=alert(1)>.ts";
		const dir = "<img src=x onerror=alert(2)>";
		render(
			<FileTree
				files={[
					file(0, evil, ["unreviewed"]),
					{
						...file(1, `${dir}/b.ts`, ["unreviewed"]),
						status: "renamed",
						oldPath: "old/b.ts",
					},
				]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const tip = await tipOf(screen.getByRole("button", { name: /alert\(1\)/ }));
		expect(tip.querySelector("img")).toBeNull();
		expect(legendOf(tip).title).toBe("<img src=x onerror=alert(1)>.ts");
		expect(tip.querySelector("[data-tooltip-path]")?.textContent).toBe(evil);
		// A folder named with markup.
		const folder = await tipOf(
			document.querySelector(`[data-folder="${dir}"]`) as HTMLElement,
		);
		expect(folder.querySelector("img")).toBeNull();
		expect(legendOf(folder).title).toBe(dir);
		// The moved-away entry's "Moved to" line.
		const moved = await tipOf(
			document.querySelector('[data-moved="old/b.ts"]') as HTMLElement,
		);
		expect(moved.querySelector("img")).toBeNull();
		expect(legendOf(moved).lines).toEqual([["moved", `Moved to ${dir}/b.ts`]]);
		expect(document.querySelector("img")).toBeNull();
	});
});

describe("folders", () => {
	afterEach(() => {
		cleanup();
		localStorage.clear();
		vi.restoreAllMocks();
	});

	const folder = (path: string) =>
		document.querySelector<HTMLElement>(
			`[data-folder="${path}"]`,
		) as HTMLElement;
	const fileRow = (name: RegExp) => screen.queryByRole("button", { name });

	it("shows each folder's accumulated progress in a file row's columns", () => {
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const src = folder("src");
		expect(src.tagName).toBe("BUTTON");
		// The whole group (row and children) in a border; nested groups nest.
		const group = src.closest("li");
		expect(group?.className).toContain("border-line");
		expect(group?.contains(folder("src/a/deep"))).toBe(true);
		expect(folder("src/a/deep").closest("li")?.className).toContain(
			"border-line",
		);
		expect(group?.contains(screen.getByRole("button", { name: /b\.ts/ }))).toBe(
			true,
		);
		// The row itself is tinted, unlike a file's.
		expect(src.className).toContain("bg-band");
		expect(
			screen.getByRole("button", { name: /b\.ts/ }).className,
		).not.toContain("bg-band");
		expect(src).toHaveAttribute("aria-expanded", "true");
		expect(numbers(src)).toBe("4 / 8 lines · 2 files left");
		expect(src).toHaveAccessibleName(/^src.*4 \/ 8 lines · 2 files left$/);
		expect(
			within(src).getByRole("img", { name: "9 lines added, 3 deleted" }),
		).toBeInTheDocument();
		// No cluster count (CAR-532).
		expect(within(src).queryByRole("img", { name: /cluster/ })).toBeNull();
		expect(part(bar(src), "reviewed")).toBe(50);
		expect(src).not.toHaveAttribute("data-finished");
		expect(numbers(folder("src/a/deep"))).toBe("4 / 6 lines · 1 file left");
		// All crossed off: finished, styled like a finished file.
		const gen = folder("gen");
		expect(numbers(gen)).toBe("crossed off");
		expect(gen).toHaveAttribute("data-finished");
		expect(gen.className).toContain("bg-ok/8");
		expect(part(bar(gen), "crossed-off")).toBe(100);
	});

	it("follows the unit", () => {
		const { rerender } = render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		expect(numbers(folder("src"))).toBe("4 / 8 lines · 2 files left");
		rerender(
			<FileTree
				files={files}
				unit="files"
				current={null}
				onSelect={() => {}}
			/>,
		);
		expect(numbers(folder("src"))).toBe("1 / 3 files");
	});

	it("folds and unfolds by click, Enter and Space; folding changes no numbers", async () => {
		const user = userEvent.setup();
		const onSelect = vi.fn();
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={onSelect}
			/>,
		);
		const src = folder("src");
		const before = numbers(src);
		const width = part(bar(src), "reviewed");
		await user.click(src);
		expect(src).toHaveAttribute("aria-expanded", "false");
		expect(fileRow(/one\.ts/)).toBeNull();
		expect(fileRow(/b\.ts/)).toBeNull();
		expect(folder("src/a/deep")).toBeNull();
		// Others stay.
		expect(fileRow(/api\.g\.cs/)).not.toBeNull();
		expect(numbers(src)).toBe(before);
		expect(part(bar(src), "reviewed")).toBe(width);
		expect(src).not.toHaveAttribute("data-finished");
		await user.keyboard("{Enter}");
		expect(src).toHaveAttribute("aria-expanded", "true");
		expect(fileRow(/one\.ts/)).not.toBeNull();
		await user.keyboard(" ");
		expect(src).toHaveAttribute("aria-expanded", "false");
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("never shows a folded folder finished while anything in it is left", async () => {
		const renamed = file(5, "docs/new.md", ["unreviewed"]);
		renamed.clusters = renamed.clusters.map((c) => ({
			...c,
			kind: "file" as const,
			lines: 0,
		}));
		const docs = [file(4, "docs/a.md", ["reviewed"]), renamed];
		render(
			<FileTree files={docs} unit="lines" current={null} onSelect={() => {}} />,
		);
		const row = folder("docs");
		await userEvent.click(row);
		expect(row).toHaveAttribute("aria-expanded", "false");
		// Every line is reviewed, but the rename is left.
		expect(numbers(row)).toBe("2 / 2 lines · 1 file left");
		expect(part(bar(row), "reviewed")).toBeLessThan(100);
		expect(row).not.toHaveAttribute("data-finished");
		expect(row.className).not.toContain("bg-ok");
	});

	it("unfolds a folded folder only when a file inside it is opened, never on scrolling", async () => {
		const user = userEvent.setup();
		const tree = (
			current: number | null,
			opened: number | null,
			seq: number,
		) => (
			<FileTree
				files={files}
				unit="lines"
				current={current}
				opened={opened}
				onSelect={() => {}}
				revealSeq={seq}
			/>
		);
		const { rerender } = render(tree(2, null, 0));
		await user.click(folder("src"));
		await user.click(folder("src/a/deep"));
		await user.click(folder("src"));
		expect(folder("src")).toHaveAttribute("aria-expanded", "false");
		// Scrolling through files inside it: it stays folded.
		rerender(tree(0, null, 0));
		rerender(tree(1, null, 0));
		rerender(tree(3, null, 0));
		rerender(tree(0, null, 0));
		expect(folder("src")).toHaveAttribute("aria-expanded", "false");
		// Opening a file deep inside it (a pick, a link, its header): every
		// folded ancestor unfolds, whichever file is in view.
		rerender(tree(3, 0, 1));
		expect(folder("src")).toHaveAttribute("aria-expanded", "true");
		expect(folder("src/a/deep")).toHaveAttribute("aria-expanded", "true");
		expect(fileRow(/one\.ts/)).not.toBeNull();
	});

	it("dots the opened file (filled) and the one in view (a ring), on their rows and folders; opened wins", async () => {
		const tree = (current: number | null, opened: number | null) => (
			<FileTree
				files={files}
				unit="lines"
				current={current}
				opened={opened}
				onSelect={() => {}}
			/>
		);
		const { rerender } = render(tree(0, null));
		const dot = (row: HTMLElement) =>
			row
				.querySelector('[data-testid="tree-dot"]')
				?.getAttribute("data-mark") ?? null;
		const one = () => fileRow(/one\.ts/) as HTMLElement;
		for (const path of ["src", "src/a/deep"]) {
			expect(dot(folder(path)), path).toBe("in view");
			expect(folder(path)).toHaveAccessibleName(/holds the file in view$/);
			expect(folder(path)).not.toHaveAttribute("aria-current");
		}
		expect(dot(one())).toBe("in view");
		expect(one()).toHaveAccessibleName(/in view/);
		// Both accent: a ring for the file in view, filled for the opened one.
		const look = (row: HTMLElement) =>
			row.querySelector('[data-testid="tree-dot"]')?.getAttribute("class") ??
			"";
		expect(look(one())).toContain("border-accent");
		expect(look(one())).not.toContain("bg-");
		expect(dot(folder("gen"))).toBeNull();
		// Opened api.g.cs, scrolled to one.ts: each its own dot.
		rerender(tree(0, 3));
		expect(dot(folder("gen"))).toBe("opened");
		expect(folder("gen")).toHaveAccessibleName(
			/crossed off, holds the opened file$/,
		);
		expect(dot(fileRow(/api\.g\.cs/) as HTMLElement)).toBe("opened");
		expect(look(fileRow(/api\.g\.cs/) as HTMLElement)).toContain("bg-accent");
		expect(look(fileRow(/api\.g\.cs/) as HTMLElement)).not.toContain("border");
		expect(dot(folder("src"))).toBe("in view");
		// Opened two.ts while one.ts is in view: the shared folders show
		// only the opened dot.
		rerender(tree(0, 1));
		expect(dot(folder("src"))).toBe("opened");
		expect(dot(folder("src/a/deep"))).toBe("opened");
		expect(folder("src")).not.toHaveAccessibleName(/in view/);
		expect(dot(one())).toBe("in view");
		expect(dot(fileRow(/two\.ts/) as HTMLElement)).toBe("opened");
		// The opened file is in view too: one dot, opened.
		rerender(tree(1, 1));
		expect(dot(fileRow(/two\.ts/) as HTMLElement)).toBe("opened");
		expect(document.querySelectorAll('[data-mark="in view"]')).toHaveLength(0);
		// Folded, the folder keeps its dot.
		await userEvent.click(folder("src"));
		expect(dot(folder("src"))).toBe("opened");
		expect(document.querySelectorAll('[aria-current="true"]')).toHaveLength(0);
		rerender(tree(null, null));
		expect(document.querySelectorAll('[data-testid="tree-dot"]')).toHaveLength(
			0,
		);
	});

	it("caps a folder's crossed-off share like a file's", () => {
		render(
			<FileTree
				files={[
					file(0, "d/a.ts", ["crossed-off", "crossed-off"]),
					file(1, "d/b.ts", ["unreviewed", "unreviewed"]),
				]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		expect(part(bar(folder("d")), "crossed-off")).toBe(20);
		expect(part(bar(folder("d")), "reviewed")).toBe(0);
	});

	it("keeps folds per PR in storage and ignores unknown paths", async () => {
		const key = "crb:folds:o/r#1";
		localStorage.setItem(key, JSON.stringify(["gen", "nope", 5]));
		const tree = (k: string) => (
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
				foldKey={k}
			/>
		);
		const { unmount } = render(tree(key));
		expect(folder("gen")).toHaveAttribute("aria-expanded", "false");
		expect(folder("src")).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(folder("src"));
		expect(JSON.parse(localStorage.getItem(key) ?? "")).toEqual(
			expect.arrayContaining(["gen", "src"]),
		);
		unmount();
		render(tree(key));
		expect(folder("src")).toHaveAttribute("aria-expanded", "false");
		cleanup();
		// Another PR has its own.
		render(tree("crb:folds:o/r#2"));
		expect(folder("src")).toHaveAttribute("aria-expanded", "true");
	});

	it("folds in memory when storage throws", async () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
				foldKey="crb:folds:o/r#1"
			/>,
		);
		expect(folder("src")).toHaveAttribute("aria-expanded", "true");
		await userEvent.click(folder("src"));
		expect(folder("src")).toHaveAttribute("aria-expanded", "false");
		expect(fileRow(/one\.ts/)).toBeNull();
	});
	it("keeps a stored fold over the current file on load, remount and scrolling", () => {
		const key = "crb:folds:o/r#3";
		localStorage.setItem(key, JSON.stringify(["src"]));
		const tree = (
			current: number | null,
			revealSeq = 0,
			opened: number | null = null,
		) => (
			<FileTree
				files={files}
				unit="lines"
				current={current}
				opened={opened}
				onSelect={() => {}}
				foldKey={key}
				revealSeq={revealSeq}
			/>
		);
		// Mounted with the opened file inside it (a remount: the sheet), after
		// earlier picks (revealSeq already above 0).
		const { unmount } = render(tree(0, 3, 0));
		expect(folder("src")).toHaveAttribute("aria-expanded", "false");
		expect(folder("src")).toHaveAttribute("data-holds-opened");
		unmount();
		// A reload: nothing current, then the file in view settles, then the
		// reviewer scrolls on.
		const { rerender } = render(tree(null));
		rerender(tree(0));
		rerender(tree(1));
		expect(folder("src")).toHaveAttribute("aria-expanded", "false");
		expect(JSON.parse(localStorage.getItem(key) ?? "")).toEqual(["src"]);
		// Opening a file in it unfolds it.
		rerender(tree(1, 1, 1));
		expect(folder("src")).toHaveAttribute("aria-expanded", "true");
		expect(localStorage.getItem(key)).toBeNull();
	});

	it("writes storage only when the folds change", async () => {
		const set = vi.spyOn(Storage.prototype, "setItem");
		const tree = (current: number | null) => (
			<FileTree
				files={files}
				unit="lines"
				current={current}
				onSelect={() => {}}
				foldKey="crb:folds:o/r#6"
			/>
		);
		const { rerender } = render(tree(null));
		expect(set).not.toHaveBeenCalled();
		await userEvent.click(folder("gen"));
		expect(set).toHaveBeenCalledTimes(1);
		rerender(tree(0));
		rerender(tree(1));
		rerender(tree(2));
		expect(set).toHaveBeenCalledTimes(1);
	});

	it("doesn't redo an earlier reveal once the PR is known", () => {
		const key = "crb:folds:o/r#7";
		localStorage.setItem(key, JSON.stringify(["src"]));
		const tree = (k: string | null) => (
			<FileTree
				files={files}
				unit="lines"
				current={0}
				opened={0}
				onSelect={() => {}}
				foldKey={k}
				// A pick made earlier, before this mount.
				revealSeq={2}
			/>
		);
		const { rerender } = render(tree(null));
		rerender(tree(key));
		expect(folder("src")).toHaveAttribute("aria-expanded", "false");
	});

	it("reveals on an explicit navigation, even right after load", () => {
		const key = "crb:folds:o/r#4";
		localStorage.setItem(key, JSON.stringify(["src", "gen"]));
		const tree = (current: number | null, revealSeq: number) => (
			<FileTree
				files={files}
				unit="lines"
				current={current}
				opened={current}
				onSelect={() => {}}
				foldKey={key}
				revealSeq={revealSeq}
			/>
		);
		const { rerender } = render(tree(null, 0));
		// A link on a cold open: null to a file, with a reveal request.
		rerender(tree(2, 1));
		expect(folder("src")).toHaveAttribute("aria-expanded", "true");
		expect(folder("gen")).toHaveAttribute("aria-expanded", "false");
		expect(JSON.parse(localStorage.getItem(key) ?? "")).toEqual(["gen"]);
	});

	it("keeps folds made before the PR is known, and reveals the linked file once it is", async () => {
		const key = "crb:folds:o/r#5";
		localStorage.setItem(key, JSON.stringify(["src", "gen"]));
		const tree = (
			k: string | null,
			current: number | null,
			opened: number | null,
			seq: number,
		) => (
			<FileTree
				files={files}
				unit="lines"
				current={current}
				opened={opened}
				onSelect={() => {}}
				foldKey={k}
				revealSeq={seq}
			/>
		);
		const { rerender } = render(tree(null, null, null, 0));
		await userEvent.click(folder("gen"));
		// A link landed before the session: its file is in src.
		rerender(tree(null, 2, 2, 1));
		// The scroll tracker moved on to gen's file before the key arrived:
		// the reveal is still the linked file's.
		rerender(tree(null, 3, 2, 1));
		rerender(tree(key, 3, 2, 1));
		expect(folder("gen")).toHaveAttribute("aria-expanded", "false");
		expect(folder("src")).toHaveAttribute("aria-expanded", "true");
		expect(JSON.parse(localStorage.getItem(key) ?? "")).toEqual(["gen"]);
	});

	it("never draws a folder's meter full while a file without clusters is left", () => {
		const empty: FileView = { ...file(7, "docs/empty.md", []), done: false };
		render(
			<FileTree
				files={[file(6, "docs/a.md", ["reviewed"]), empty]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const row = folder("docs");
		expect(numbers(row)).toBe("2 / 2 lines · 1 file left");
		expect(part(bar(row), "reviewed")).toBeLessThan(100);
		expect(row).not.toHaveAttribute("data-finished");
	});
});

/** A review thread on `path`: open and not the viewer's turn unless said. */
const thread = (
	path: string,
	more: Partial<ReviewThread> = {},
): ReviewThread => ({
	id: `T:${path}`,
	path,
	line: 1,
	currentLine: 1,
	loaded: true,
	excerpt: "",
	html: "",
	body: "",
	createdAt: "2026-01-03T09:00:00Z",
	lastActivityAt: "2026-01-03T09:00:00Z",
	author: "rev1",
	bot: false,
	avatarUrl: "",
	participants: [],
	lastAuthor: { login: "octo", avatarUrl: "", bot: false },
	commentCount: 1,
	hasReply: false,
	outdated: false,
	resolved: false,
	code: null,
	anchor: null,
	attention: [],
	yourTurn: false,
	viewerCan: { reply: true, resolve: true, unresolve: false },
	commit: "",
	subject: "line",
	...more,
});

/** Threads by file path. */
const threadsBy =
	(threads: ReviewThread[]) =>
	(f: FileView): ReviewThread[] =>
		threads.filter((t) => t.path === f.path);

describe("a folded folder's waiting dot", () => {
	afterEach(() => {
		cleanup();
		localStorage.clear();
	});

	const folder = (path: string) =>
		document.querySelector<HTMLElement>(
			`[data-folder="${path}"]`,
		) as HTMLElement;
	const dot = (row: HTMLElement) =>
		row.querySelector<HTMLElement>('[data-testid="tree-threads"]');
	const tree = (
		threads: ReviewThread[],
		list: FileView[] = files,
		loading = false,
	) => (
		<FileTree
			files={list}
			unit="lines"
			current={null}
			onSelect={() => {}}
			threadsOf={threadsBy(threads)}
			threadsLoading={loading}
		/>
	);

	it("shows a yellow dot, named after the numbers, when a thread deep inside waits on you; open, nothing new", async () => {
		const user = userEvent.setup();
		render(
			tree([
				thread("src/a/deep/one.ts", { yourTurn: true }),
				thread("src/a/deep/two.ts", { yourTurn: true }),
				thread("src/b.ts"),
			]),
		);
		const src = folder("src");
		// Open: its files show their own dots; the folder none.
		expect(dot(src)).toBeNull();
		expect(src).not.toHaveAccessibleName(/wait/);
		await user.click(src);
		const d = dot(src);
		expect(d).not.toBeNull();
		expect(d?.querySelector(".bg-warn")).not.toBeNull();
		expect(src).toHaveAccessibleName(
			new RegExp(`${numbers(src)}, 2 threads wait on you$`),
		);
		// In the file rows' column: before the counts, the meter last.
		const kids = [...src.children];
		expect(kids.indexOf(d as Element)).toBeLessThan(
			kids.indexOf(
				src.querySelector('[data-testid="tree-numbers"]') as Element,
			),
		);
		expect(kids.at(-1)).toBe(bar(src));
		// The tooltip says it too, on focus.
		src.focus();
		await waitFor(() =>
			expect(
				document.querySelector('[role="tooltip"]:not([hidden])'),
			).toHaveTextContent("2 threads wait on you"),
		);
		// A nested folded folder says it too; the other one stays plain.
		await user.click(src);
		await user.click(folder("src/a/deep"));
		expect(folder("src/a/deep")).toHaveAccessibleName(/2 threads wait on you$/);
		expect(dot(folder("gen"))).toBeNull();
	});

	it("says one thread in the singular and coexists with the accent dot", async () => {
		const user = userEvent.setup();
		render(
			<FileTree
				files={files}
				unit="lines"
				current={2}
				opened={2}
				onSelect={() => {}}
				threadsOf={threadsBy([thread("src/b.ts", { yourTurn: true })])}
			/>,
		);
		await user.click(folder("src"));
		expect(dot(folder("src"))).not.toBeNull();
		expect(
			folder("src").querySelector('[data-testid="tree-dot"]'),
		).not.toBeNull();
		expect(folder("src")).toHaveAccessibleName(
			/files left, 1 thread waits on you, holds the opened file$/,
		);
	});

	it("shows nothing for resolved threads, others' turns, or while threads load", async () => {
		const user = userEvent.setup();
		const { rerender } = render(
			tree([
				thread("src/b.ts", { yourTurn: true, resolved: true }),
				thread("src/a/deep/one.ts"),
			]),
		);
		await user.click(folder("src"));
		expect(dot(folder("src"))).toBeNull();
		expect(folder("src")).not.toHaveAccessibleName(/wait/);
		const waiting = [thread("src/b.ts", { yourTurn: true })];
		rerender(tree(waiting, files, true));
		expect(dot(folder("src"))).toBeNull();
		rerender(tree(waiting));
		expect(dot(folder("src"))).not.toBeNull();
	});

	it("counts only real files, never old paths", async () => {
		const user = userEvent.setup();
		const moved: FileView[] = [
			{
				...file(0, "new/x.ts", ["unreviewed"]),
				status: "renamed",
				oldPath: "old/x.ts",
			},
			{
				...file(1, "new/y.ts", ["unreviewed"]),
				status: "renamed",
				oldPath: "lib/y.ts",
			},
			file(2, "lib/c.ts", ["unreviewed"]),
		];
		render(
			tree(
				[
					thread("new/x.ts", { yourTurn: true }),
					thread("new/y.ts", { yourTurn: true }),
				],
				moved,
			),
		);
		await user.click(screen.getByRole("button", { name: "Fold all" }));
		// A ghost (old paths only) and a folder whose waiting file only
		// passed through: no dot. Where the files are now: one.
		expect(dot(folder("old"))).toBeNull();
		expect(dot(folder("lib"))).toBeNull();
		expect(folder("new")).toHaveAccessibleName(/2 threads wait on you$/);
	});
});

describe("renamed files", () => {
	afterEach(() => {
		cleanup();
		localStorage.clear();
	});

	const folder = (path: string) =>
		document.querySelector<HTMLElement>(
			`[data-folder="${path}"]`,
		) as HTMLElement;
	const moved = (old: string) =>
		document.querySelector<HTMLElement>(`[data-moved="${old}"]`) as HTMLElement;
	const renamed = (index: number, path: string, oldPath: string): FileView => ({
		...file(index, path, ["unreviewed"]),
		status: "renamed",
		oldPath,
	});
	// Moved to another folder, renamed in place, and a plain file.
	const tree = [
		renamed(0, "new/x.ts", "old/x.ts"),
		renamed(1, "lib/b.ts", "lib/a.ts"),
		file(2, "lib/c.ts", ["reviewed"]),
	];

	it("shows the old path as a faded entry that opens the same file", async () => {
		const onSelect = vi.fn();
		render(
			<FileTree files={tree} unit="lines" current={null} onSelect={onSelect} />,
		);
		for (const [old, index] of [
			["old/x.ts", 0],
			["lib/a.ts", 1],
		] as const) {
			const entry = moved(old);
			expect(entry, old).not.toBeNull();
			expect(entry.className).toContain("opacity-60");
			// Reversed rename icon in red; no counts, meter or status.
			const icon = entry.querySelector("svg");
			expect(icon?.getAttribute("class")).toContain("text-bad");
			expect(icon?.getAttribute("class")).toContain("-scale-x-100");
			expect(entry.querySelector('[data-testid="tree-meter"]')).toBeNull();
			expect(entry.querySelector('[data-testid="change-count"]')).toBeNull();
			expect(within(entry).queryByRole("img")).toBeNull();
			await userEvent.click(entry);
			expect(onSelect).toHaveBeenLastCalledWith(index);
		}
		expect(moved("old/x.ts")).toHaveAccessibleName("x.ts, moved away");
		expect(moved("old/x.ts")).toHaveAccessibleDescription("moved to new/x.ts");
		// The new path's rename icon is green.
		const now = screen
			.getAllByRole("button", { name: /x\.ts/ })
			.find((b) => !b.hasAttribute("data-moved")) as HTMLElement;
		expect(
			now.querySelector('[data-testid="change-kind"]')?.getAttribute("class"),
		).toContain("text-ok");
		// Its tooltip says where it went.
		expect(await tipOf(moved("old/x.ts"))).toHaveTextContent(
			"Moved to new/x.ts",
		);
	});

	it("counts each file once, at its new path; a folder of old paths is a ghost", () => {
		render(
			<FileTree
				files={tree}
				unit="lines"
				current={0}
				opened={1}
				onSelect={() => {}}
			/>,
		);
		const ghost = folder("old");
		expect(ghost).toHaveAttribute("data-ghost");
		expect(ghost).toHaveAccessibleName("old, moved away");
		expect(folder("new")).not.toHaveAccessibleName(/moved away/);
		expect(ghost.className).toContain("opacity-60");
		expect(ghost.querySelector('[data-testid="tree-meter"]')).toBeNull();
		expect(ghost.querySelector('[data-testid="tree-numbers"]')).toBeNull();
		expect(ghost.querySelector('[data-testid="change-count"]')).toBeNull();
		expect(ghost).toHaveAttribute("aria-expanded", "true");
		// Old paths never get dots, nor do their ghost folders.
		expect(ghost.querySelector('[data-testid="tree-dot"]')).toBeNull();
		expect(
			moved("old/x.ts").querySelector('[data-testid="tree-dot"]'),
		).toBeNull();
		expect(
			moved("lib/a.ts").querySelector('[data-testid="tree-dot"]'),
		).toBeNull();
		// A folder with real files and old paths: numbers from the real ones.
		expect(
			folder("lib").querySelector('[data-testid="tree-numbers"]')?.textContent,
		).toBe("2 / 4 lines · 1 file left");
		expect(
			folder("new").querySelector('[data-testid="tree-numbers"]')?.textContent,
		).toBe("0 / 2 lines · 1 file left");
		expect(
			folder("lib")
				.querySelector('[data-testid="tree-dot"]')
				?.getAttribute("data-mark"),
		).toBe("opened");
		expect(
			folder("new")
				.querySelector('[data-testid="tree-dot"]')
				?.getAttribute("data-mark"),
		).toBe("in view");
		// Ghosts fold like any folder.
		return userEvent.click(ghost).then(() => {
			expect(ghost).toHaveAttribute("aria-expanded", "false");
			expect(moved("old/x.ts")).toBeNull();
		});
	});

	it("folds every folder with Fold all, ghosts too, and opens them with Open all", async () => {
		const key = "crb:folds:o/r#9";
		const user = userEvent.setup();
		const { unmount } = render(
			<FileTree
				files={tree}
				unit="lines"
				current={0}
				onSelect={() => {}}
				foldKey={key}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Fold all" }));
		for (const path of ["lib", "new", "old"]) {
			expect(folder(path), path).toHaveAttribute("aria-expanded", "false");
		}
		// The file in view stays hidden: only opening a file reveals it.
		expect(screen.queryByRole("button", { name: /c\.ts/ })).toBeNull();
		expect(JSON.parse(localStorage.getItem(key) ?? "").sort()).toEqual([
			"lib",
			"new",
			"old",
		]);
		unmount();
		render(
			<FileTree
				files={tree}
				unit="lines"
				current={0}
				onSelect={() => {}}
				foldKey={key}
			/>,
		);
		expect(folder("new")).toHaveAttribute("aria-expanded", "false");
		await user.click(screen.getByRole("button", { name: "Open all" }));
		for (const path of ["lib", "new", "old"]) {
			expect(folder(path), path).toHaveAttribute("aria-expanded", "true");
		}
		expect(localStorage.getItem(key)).toBeNull();
	});
});

describe("a file's agent threads", () => {
	afterEach(cleanup);

	it("get a second, agent-tinted dot named by their count", () => {
		const asked = {
			id: "A1",
			anchor: {
				subject: "file" as const,
				path: "src/a/deep/one.ts",
				commit: "h",
			},
			openedBy: "human" as const,
			at: "2026-11-07T10:00:00Z",
			messages: [],
			resolved: false,
			waiting: true,
			unread: false,
		};
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
				agentThreadsOf={(f) => (f.path === asked.anchor.path ? [asked] : [])}
			/>,
		);
		const dots = screen.getAllByTestId("tree-agent-threads");
		expect(dots).toHaveLength(1);
		expect(dots[0]?.textContent).toBe("1 agent thread in this file, 1 waiting");
		expect(dots[0]?.querySelector(".bg-agent-ink")).not.toBeNull();
		expect(screen.queryByTestId("tree-threads")).toBeNull();
	});
});

describe("unread agent messages", () => {
	afterEach(cleanup);

	it("the accent dot shows on a file and its folders while a conversation under them is unread", () => {
		const unread = new Set(["src/a/deep/one.ts"]);
		const { rerender } = render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
				agentUnreadOf={(f) => unread.has(f.path)}
			/>,
		);
		const dots = screen.getAllByTestId("tree-agent-unread");
		const rows = dots.map(
			(d) =>
				d.closest("button")?.getAttribute("data-folder") ??
				d.closest("button")?.textContent,
		);
		// The file, and each folder holding it ("a/deep" is one row).
		expect(rows).toEqual([
			"src",
			"src/a/deep",
			expect.stringContaining("one.ts"),
		]);
		for (const d of dots) {
			expect(d.querySelector(".bg-accent")).not.toBeNull();
		}
		expect(
			screen.getByRole("button", { name: /one\.ts.*new agent messages/ }),
		).toBeInTheDocument();
		unread.clear();
		rerender(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
				agentUnreadOf={(f) => unread.has(f.path)}
			/>,
		);
		expect(screen.queryByTestId("tree-agent-unread")).toBeNull();
	});
});

describe("FileTree: a custom cluster layout (CAR-240)", () => {
	afterEach(cleanup);

	it("a split file's row and its folder count lines, never clusters (CAR-532)", () => {
		// Four added lines cut before new 3: two layout clusters of one.
		const split: FileView = {
			...file(0, "src/x/split.ts", ["unreviewed"]),
			clusters: [
				{
					key: "0:0",
					kind: "lines",
					oldStart: 1,
					oldCount: 0,
					newStart: 1,
					newCount: 4,
					removed: [],
					added: ["a", "b", "c", "d"],
					lines: 4,
					state: "unreviewed",
				},
			],
			layout: { cuts: [{ o: null, n: 3, by: "me" }], joins: [] },
		};
		const plain = file(1, "src/x/plain.ts", ["unreviewed"]);
		render(
			<FileTree
				files={[split, plain]}
				unit="lines"
				current={null}
				onSelect={() => {}}
			/>,
		);
		const labels = (row: HTMLElement) =>
			within(row.querySelector('[data-testid="change-count"]') as HTMLElement)
				.getAllByRole("img")
				.map((g) => g.getAttribute("aria-label"));
		const row = (name: RegExp) => screen.getByRole("button", { name });
		for (const r of [row(/split\.ts/), row(/plain\.ts/)]) {
			expect(labels(r).some((l) => l?.includes("cluster"))).toBe(false);
		}
		expect(numbers(row(/split\.ts/))).toBe("0 of 4 lines reviewed");
		const folder = document.querySelector(
			'[data-folder-group="src/x"]',
		) as HTMLElement;
		const folderRow = within(folder).getAllByRole("button")[0] as HTMLElement;
		expect(labels(folderRow).some((l) => l?.includes("cluster"))).toBe(false);
		expect(numbers(folderRow)).toMatch(/^0 \/ \d+ lines · 2 files left$/);
	});
});

describe("FileTree's Review Artifacts section (CAR-438)", () => {
	afterEach(() => {
		cleanup();
		advanced.set(false);
	});
	const art = (i: number, path: string, states: ClusterState[]) =>
		file(1_000_000 + i, `Review Artifacts/${path}`, states);
	const tree = (artifacts: {
		files: FileView[];
		pending?: boolean;
		failed?: string | null;
		importing?: boolean;
	}) =>
		render(
			<FileTree
				files={files}
				unit="lines"
				current={null}
				onSelect={() => {}}
				artifacts={{ pending: false, failed: null, ...artifacts }}
			/>,
		);

	it("lists a title first, the artifacts as their own folders, then the Files title, then the PR's files", () => {
		tree({ files: [art(0, "perf/report.md", ["unreviewed"])] });
		const title = screen.getByTestId("tree-artifacts-title");
		expect(title.textContent).toContain("Review Artifacts");
		const divider = screen.getByTestId("tree-files-divider");
		expect(divider.textContent).toContain("Files");
		// The artifact's own folder ("perf") and file, no pseudo-folder row.
		const section = screen.getByTestId("tree-artifacts");
		expect(
			within(section)
				.getAllByTestId("tree-name")
				.map((n) => n.textContent),
		).toEqual(["perf", "report.md"]);
		expect(
			screen.queryByRole("button", { name: /^Review Artifacts/ }),
		).toBeNull();
		// Before the divider in document order; the PR's files after it.
		expect(
			title.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		const first = screen
			.getAllByTestId("tree-name")
			.find((n) => n.textContent?.includes("one.ts"));
		expect(
			divider.compareDocumentPosition(first as Node) &
				Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		// No Upload in the tree: it is the list's.
		expect(
			screen.queryByRole("button", { name: "Upload Review Artifact" }),
		).toBeNull();
	});

	it("while they load: a busy row under the title, never no artifacts", () => {
		tree({ files: [], pending: true });
		const section = screen.getByTestId("tree-artifacts");
		expect(
			within(section).getByLabelText("Loading review artifacts"),
		).toBeTruthy();
		expect(screen.getByTestId("tree-artifacts-title").textContent).toContain(
			"Review Artifacts",
		);
	});

	it("GitHub's first read: a spinner over the tree, no section made for it (nothing moves)", () => {
		tree({ files: [], importing: true });
		expect(
			within(screen.getByTestId("file-tree")).getByRole("status", {
				name: "Loading GitHub artifacts",
			}),
		).toBeTruthy();
		expect(screen.getByTestId("file-tree").getAttribute("aria-busy")).toBe(
			"true",
		);
		expect(screen.queryByTestId("tree-artifacts-title")).toBeNull();
		expect(screen.queryByTestId("tree-artifacts")).toBeNull();
		cleanup();
		tree({ files: [] });
		expect(screen.queryByRole("status")).toBeNull();
		expect(
			screen.getByTestId("file-tree").getAttribute("aria-busy"),
		).toBeNull();
	});

	it("without artifacts and Advanced off: no titles, the tree as ever", () => {
		tree({ files: [] });
		expect(screen.queryByTestId("tree-artifacts")).toBeNull();
		expect(screen.queryByTestId("tree-artifacts-title")).toBeNull();
		expect(screen.queryByTestId("tree-files-divider")).toBeNull();
	});

	it("without artifacts and Advanced on: the empty section, titled", () => {
		advanced.set(true);
		tree({ files: [] });
		expect(screen.getByTestId("tree-artifacts-title")).toBeTruthy();
		expect(screen.getByTestId("tree-files-divider")).toBeTruthy();
	});
});
