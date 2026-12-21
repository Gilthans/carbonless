// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Progress } from "../../shared/types";
import { ShortcutsProvider, useShortcut } from "../shortcuts";
import { compactCount, Meter, ProgressBar } from "./ProgressBar";
import { UNITS, type Unit } from "./unit";

const sample: Progress = {
	clusters: { total: 39, reviewed: 18, crossedOff: 4 },
	lines: { total: 400, reviewed: 100, crossedOff: 50 },
	files: { total: 10, reviewed: 2, crossedOff: 1, done: 3 },
};

describe("ProgressBar", () => {
	afterEach(cleanup);

	it("shows one bar in the selected unit", () => {
		const { rerender } = render(
			<ProgressBar progress={sample} unit="lines" onUnitChange={() => {}} />,
		);
		const bars = screen.getAllByRole("progressbar");
		expect(bars).toHaveLength(1);
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar).toHaveAttribute("aria-valuenow", "28");
		expect(bar).toHaveTextContent("28%");
		expect(bar).toHaveTextContent("100 / 350 lines reviewed");

		// Lines and files only: no Clusters choice (CAR-532).
		expect(
			screen.getAllByRole("option").map((o) => o.getAttribute("value")),
		).toEqual(["lines", "files"]);
		expect(bar.textContent).not.toMatch(/cluster/);

		rerender(
			<ProgressBar progress={sample} unit="files" onUnitChange={() => {}} />,
		);
		expect(bar).toHaveAttribute("aria-valuenow", "22");
		expect(bar).toHaveTextContent("2 / 9 files reviewed");
	});

	it("says, with a `~`, that Ignore whitespace leaves whitespace-only changes out, only while any are (CAR-156)", () => {
		const { rerender } = render(
			<ProgressBar
				progress={sample}
				unit="lines"
				onUnitChange={() => {}}
				whitespaceLeftOut={3}
			/>,
		);
		const note = screen.getByRole("img", {
			name: "Whitespace-only changes not counted",
		});
		expect(note).toHaveTextContent("~");
		rerender(
			<ProgressBar
				progress={sample}
				unit="lines"
				onUnitChange={() => {}}
				whitespaceLeftOut={1}
			/>,
		);
		expect(
			screen.getByRole("img", {
				name: "Whitespace-only changes not counted",
			}),
		).toBeInTheDocument();
		// Nothing else to count: "Nothing to read", the `~` beside it.
		rerender(
			<ProgressBar
				progress={sample}
				unit="lines"
				onUnitChange={() => {}}
				instead="empty"
				whitespaceLeftOut={2}
			/>,
		);
		expect(
			screen.getByRole("progressbar", { name: "Review progress" }),
		).toHaveTextContent("Nothing to read");
		expect(
			screen.getByRole("img", {
				name: "Whitespace-only changes not counted",
			}),
		).toBeInTheDocument();
		for (const none of [0, undefined]) {
			rerender(
				<ProgressBar
					progress={sample}
					unit="lines"
					onUnitChange={() => {}}
					whitespaceLeftOut={none}
				/>,
			);
			expect(screen.queryByTestId("ws-left-out")).toBeNull();
		}
	});

	it("while its counts wait on the engine, spins where the numbers go: never 0 or a percent (principle 8)", () => {
		const zero: Progress = {
			clusters: { total: 0, reviewed: 0, crossedOff: 0 },
			lines: { total: 0, reviewed: 0, crossedOff: 0 },
			files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
		};
		render(
			<ProgressBar
				progress={zero}
				unit="lines"
				onUnitChange={() => {}}
				pending
				toRead={null}
			/>,
		);
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar).toHaveAttribute("aria-busy", "true");
		expect(bar).not.toHaveAttribute("aria-valuenow");
		expect(bar).not.toHaveTextContent(/\d/);
		expect(
			screen.getByRole("status", { name: "Counting the comparison" }),
		).toBeInTheDocument();
	});

	it("pending wins over an earlier empty or failed state: a refetch spins (principle 8)", () => {
		for (const instead of ["empty", "failed"] as const) {
			render(
				<ProgressBar
					progress={sample}
					unit="lines"
					onUnitChange={() => {}}
					pending
					instead={instead}
				/>,
			);
			const bar = screen.getByRole("progressbar", { name: "Review progress" });
			expect(bar).toHaveAttribute("aria-busy", "true");
			expect(bar).not.toHaveTextContent(/Nothing to read|Not counted/);
			// Loading is never the empty answer's art either (principle 8).
			expect(screen.queryByTestId("skull-glyph")).toBeNull();
			cleanup();
		}
	});

	it("in place of counts, its own empty or failed state: never digits from another view", () => {
		for (const [instead, text] of [
			["empty", "Nothing to read"],
			["failed", "Not counted"],
		] as const) {
			render(
				<ProgressBar
					progress={sample}
					unit="lines"
					onUnitChange={() => {}}
					instead={instead}
				/>,
			);
			const bar = screen.getByRole("progressbar", { name: "Review progress" });
			expect(bar).toHaveTextContent(text);
			expect(bar).not.toHaveTextContent(/\d/);
			// The empty answer carries the skull glyph; a failure doesn't.
			const glyph = screen.queryByTestId("skull-glyph");
			if (instead === "empty") {
				expect(glyph).toHaveAttribute("aria-hidden", "true");
			} else expect(glyph).toBeNull();
			expect(bar).not.toHaveAttribute("aria-valuenow");
			cleanup();
		}
	});

	it("names the unit in the singular for one", () => {
		const one: Progress = {
			clusters: { total: 1, reviewed: 0, crossedOff: 0 },
			lines: { total: 2, reviewed: 1, crossedOff: 1 },
			files: { total: 1, reviewed: 0, crossedOff: 0, done: 0 },
		};
		const { rerender } = render(
			<ProgressBar progress={one} unit="files" onUnitChange={() => {}} />,
		);
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar).toHaveTextContent("0 / 1 file reviewed");
		rerender(
			<ProgressBar progress={one} unit="lines" onUnitChange={() => {}} />,
		);
		expect(bar).toHaveTextContent("1 / 1 line reviewed");
	});

	it("has no crossed-off legend line", () => {
		render(
			<ProgressBar progress={sample} unit="lines" onUnitChange={() => {}} />,
		);
		expect(screen.queryByText(/Crossed off, not reviewed/)).toBeNull();
	});

	it("chooses the unit", async () => {
		const onUnitChange = vi.fn();
		render(
			<ProgressBar
				progress={sample}
				unit="lines"
				onUnitChange={onUnitChange}
			/>,
		);
		expect(screen.queryAllByRole("radio")).toHaveLength(0);
		const picker = screen.getByRole("combobox", { name: "Count progress in" });
		expect(picker).toHaveValue("lines");
		// Every unit is an option, in UNITS' order.
		expect(
			Array.from((picker as HTMLSelectElement).options, (o) => o.value),
		).toEqual(UNITS.map((u) => u.id));
		expect(screen.getByRole("option", { name: "Lines" })).toHaveProperty(
			"selected",
			true,
		);
		await userEvent.selectOptions(picker, "Files");
		expect(onUnitChange).toHaveBeenCalledWith("files");
	});

	it("lets go of focus after a pointer pick, so the page's shortcuts still run (CAR-534)", async () => {
		const ran = vi.fn();
		function Page() {
			const [unit, setUnit] = useState<Unit>("lines");
			useShortcut({
				keys: "c",
				label: "Comment",
				group: "Files changed",
				run: ran,
			});
			return (
				<ProgressBar progress={sample} unit={unit} onUnitChange={setUnit} />
			);
		}
		render(
			<ShortcutsProvider>
				<Page />
			</ShortcutsProvider>,
		);
		const user = userEvent.setup();
		const picker = screen.getByRole("combobox", { name: "Count progress in" });
		await user.selectOptions(picker, "Files");
		expect(picker).toHaveValue("files");
		expect(picker).not.toHaveFocus();
		await user.keyboard("c");
		expect(ran).toHaveBeenCalledTimes(1);
		// The letter went to the shortcut, never the select's typeahead.
		expect(picker).toHaveValue("files");
	});

	it("keeps focus after a keyboard pick, for the next arrow", async () => {
		const onUnitChange = vi.fn();
		render(
			<ProgressBar
				progress={sample}
				unit="lines"
				onUnitChange={onUnitChange}
			/>,
		);
		const picker = screen.getByRole("combobox", { name: "Count progress in" });
		picker.focus();
		fireEvent.keyDown(picker, { key: "ArrowDown" });
		fireEvent.change(picker, { target: { value: "files" } });
		expect(onUnitChange).toHaveBeenCalledWith("files");
		expect(picker).toHaveFocus();
	});

	it("says nothing is left to review when everything is crossed off", () => {
		render(
			<ProgressBar
				progress={{
					clusters: { total: 2, reviewed: 0, crossedOff: 2 },
					lines: { total: 4, reviewed: 0, crossedOff: 4 },
					files: { total: 1, reviewed: 0, crossedOff: 1, done: 1 },
				}}
				unit="lines"
				onUnitChange={() => {}}
			/>,
		);
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar).toHaveAttribute("aria-valuenow", "100");
		expect(bar).toHaveTextContent("Nothing left to review");
		expect(bar).not.toHaveTextContent("100%");
		expect(bar).toHaveAttribute(
			"aria-valuetext",
			"Nothing left to review: 4 lines crossed off, 0 reviewed",
		);
	});

	it("keeps the gap for unreviewed work without emptying a segment", () => {
		const width = (name: string) =>
			Number.parseFloat(
				document.querySelector<HTMLElement>(`[data-part="${name}"]`)?.style
					.width ?? "NaN",
			);
		// 7 reviewed, 395 crossed off, 11 left: the gap's 3.3 points used to
		// come out of the 1.7-point reviewed segment first, leaving no green
		// at all under a "38%".
		const { rerender } = render(
			<Meter
				counts={{ total: 413, reviewed: 7, crossedOff: 395 }}
				incomplete
			/>,
		);
		expect(width("reviewed")).toBeGreaterThan(1);
		expect(width("crossed-off")).toBe(20);
		// The mirror: two crossed off beside 95 reviewed keep their hatch.
		rerender(
			<Meter counts={{ total: 100, reviewed: 95, crossedOff: 2 }} incomplete />,
		);
		expect(width("crossed-off")).toBeGreaterThan(1);
		expect(width("reviewed")).toBeGreaterThan(90);
		expect(width("reviewed") + width("crossed-off")).toBeCloseTo(94, 5);
		// Room for the gap already: nothing moves.
		rerender(
			<Meter
				counts={{ total: 100, reviewed: 50, crossedOff: 20 }}
				incomplete
			/>,
		);
		expect(width("reviewed")).toBe(50);
		expect(width("crossed-off")).toBe(20);
		// Nothing left: the counts are drawn as they are.
		rerender(<Meter counts={{ total: 100, reviewed: 98, crossedOff: 2 }} />);
		expect(width("reviewed")).toBe(98);
		expect(width("crossed-off")).toBe(2);
	});

	it("caps the crossed-off part at 20% of the bar", () => {
		const width = (name: string) =>
			Number.parseFloat(
				document.querySelector<HTMLElement>(`[data-part="${name}"]`)?.style
					.width ?? "NaN",
			);
		// The owner's review: 7 reviewed, 395 crossed off, 11 left of 413. The
		// hatch takes exactly 20%; the other 80% shows 7 of 18, like the "38%".
		const { rerender } = render(
			<Meter
				counts={{ total: 413, reviewed: 7, crossedOff: 395 }}
				incomplete
			/>,
		);
		expect(width("crossed-off")).toBe(20);
		expect(width("reviewed")).toBeCloseTo((7 / 18) * 80, 5);
		// Past the cap and nearly done: the gap still comes out of both parts.
		rerender(
			<Meter
				counts={{ total: 413, reviewed: 17, crossedOff: 395 }}
				incomplete
			/>,
		);
		const r = (17 / 18) * 80;
		expect(width("reviewed")).toBeCloseTo((r * 94) / (r + 20), 5);
		expect(width("crossed-off")).toBeCloseTo((20 * 94) / (r + 20), 5);
		// One reviewed beside a huge cross-off is never zero green.
		rerender(
			<Meter counts={{ total: 10000, reviewed: 1, crossedOff: 9000 }} />,
		);
		expect(width("crossed-off")).toBe(20);
		expect(width("reviewed")).toBeGreaterThan(0);
		expect(width("reviewed")).toBeCloseTo(0.08, 5);
		// Without the gap, reviewed + crossed fill the bar when all is done.
		rerender(<Meter counts={{ total: 413, reviewed: 18, crossedOff: 395 }} />);
		expect(width("reviewed")).toBeCloseTo(80, 5);
		expect(width("crossed-off")).toBe(20);
	});

	it("draws counts as they are at or below the cap", () => {
		const width = (name: string) =>
			Number.parseFloat(
				document.querySelector<HTMLElement>(`[data-part="${name}"]`)?.style
					.width ?? "NaN",
			);
		// 10% crossed off: reviewed ÷ (total − crossed) × 90% = reviewed ÷ total.
		const { rerender } = render(
			<Meter counts={{ total: 100, reviewed: 30, crossedOff: 10 }} />,
		);
		expect(width("reviewed")).toBeCloseTo(30, 10);
		expect(width("crossed-off")).toBe(10);
		rerender(<Meter counts={{ total: 7, reviewed: 3, crossedOff: 1 }} />);
		expect(width("reviewed")).toBeCloseTo((3 / 7) * 100, 10);
		expect(width("crossed-off")).toBeCloseTo((1 / 7) * 100, 10);
		// Nothing crossed off.
		rerender(<Meter counts={{ total: 9, reviewed: 4, crossedOff: 0 }} />);
		expect(width("reviewed")).toBeCloseTo((4 / 9) * 100, 10);
		expect(width("crossed-off")).toBe(0);
		// Everything crossed off: nothing left to show progress for, all hatch.
		rerender(<Meter counts={{ total: 5, reviewed: 0, crossedOff: 5 }} />);
		expect(width("reviewed")).toBe(0);
		expect(width("crossed-off")).toBe(100);
		// Empty: nothing drawn.
		rerender(<Meter counts={{ total: 0, reviewed: 0, crossedOff: 0 }} />);
		expect(width("reviewed")).toBe(0);
		expect(width("crossed-off")).toBe(0);
	});

	it("says, in files, when changes without changed lines are left (CAR-532)", () => {
		render(
			<ProgressBar
				progress={{
					clusters: { total: 2, reviewed: 1, crossedOff: 0 },
					lines: { total: 4, reviewed: 4, crossedOff: 0 },
					files: { total: 2, reviewed: 1, crossedOff: 0, done: 1 },
				}}
				unit="lines"
				onUnitChange={() => {}}
			/>,
		);
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar).toHaveAttribute("aria-valuenow", "99");
		expect(bar).toHaveAttribute(
			"aria-valuetext",
			"99%, 4 / 4 lines reviewed, 1 file left",
		);
		// The meter keeps a flag open: it never looks full.
		const flags = [...bar.querySelectorAll("[data-flag]")].map((f) =>
			f.getAttribute("data-flag"),
		);
		expect(flags).toContain("reviewed");
		expect(flags.at(-1)).toBe("todo");
		// A sign in the bar's line, never a row under it (CAR-523).
		expect(
			screen.getByRole("img", {
				name: "1 file left",
			}),
		).toBeInTheDocument();
		expect(
			screen.queryByText("1 file left", {
				selector: "p",
			}),
		).toBeNull();
	});
});

describe("a phone's counts (CAR-523)", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});
	/** Below Tailwind's `sm`: NOT_PHONE doesn't match. */
	const asPhone = () =>
		vi.stubGlobal(
			"matchMedia",
			(query: string) =>
				({
					matches: false,
					media: query,
					addEventListener: () => {},
					removeEventListener: () => {},
				}) as unknown as MediaQueryList,
		);
	const big: Progress = {
		clusters: { total: 40, reviewed: 20, crossedOff: 0 },
		lines: { total: 67890, reviewed: 12345, crossedOff: 0 },
		files: { total: 2, reviewed: 1, crossedOff: 0, done: 1 },
	};

	it("compacts four digits and up, keeps fewer as they are", () => {
		expect(compactCount(0)).toBe("0");
		expect(compactCount(999)).toBe("999");
		expect(compactCount(1000)).toBe("1k");
		expect(compactCount(1234)).toBe("1.2k");
		expect(compactCount(12345)).toBe("12.3k");
		expect(compactCount(1_234_567)).toBe("1.2m");
	});

	it("shows compact counts on a phone, the exact ones in the value text and a tooltip", async () => {
		asPhone();
		render(
			<ProgressBar
				progress={big}
				unit="lines"
				onUnitChange={() => {}}
				toRead={55555}
			/>,
		);
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar).toHaveTextContent("12.3k / 67.9k");
		expect(bar).toHaveTextContent("55.6k to read");
		expect(bar).toHaveAttribute(
			"aria-valuetext",
			"18%, 12345 / 67890 lines reviewed, 55555 to read",
		);
		const [counts, toRead] = bar.querySelectorAll("[data-compact]");
		await userEvent.hover(counts as Element);
		expect(
			await screen.findByText("12345 / 67890 lines reviewed"),
		).toBeInTheDocument();
		await userEvent.unhover(counts as Element);
		await userEvent.hover(toRead as Element);
		expect(await screen.findByText("55555 to read")).toBeInTheDocument();
	});

	it("keeps exact counts on a wider screen", () => {
		render(
			<ProgressBar
				progress={big}
				unit="lines"
				onUnitChange={() => {}}
				toRead={55555}
			/>,
		);
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar).toHaveTextContent("12345 / 67890 lines reviewed");
		expect(bar).toHaveTextContent("55555 to read");
		expect(bar.querySelector("[data-compact]")).toBeNull();
	});
});
