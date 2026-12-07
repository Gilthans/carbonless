// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RendererFile } from "./index";
import { pressedView, ViewSwitch, viewOptions } from "./ViewSwitch";

const file = (
	path: string,
	over: Partial<RendererFile> = {},
): RendererFile => ({
	path,
	binary: false,
	submodule: false,
	...over,
});

describe("viewOptions", () => {
	it.each([
		[
			"a PNG, two versions",
			file("a.png", { binary: true }),
			true,
			["slider", "fade", "binary"],
		],
		[
			"a PNG, one version (added)",
			file("a.png", { binary: true }),
			false,
			["image", "binary"],
		],
		["an SVG", file("a.svg"), true, ["slider", "fade", "text"]],
		["an SVG, one version", file("a.svg"), false, ["image", "text"]],
		[
			"an unknown binary (Image by its bytes)",
			file("a.dat", { binary: true }),
			true,
			["slider", "fade", "binary"],
		],
		[
			"a Markdown file cut at blocks: Rendered, then Text",
			file("README.md", { markdownBlocks: true }),
			false,
			["markdown", "text"],
		],
		["a Markdown file with no reason", file("README.md"), true, []],
		[
			"a Markdown file over the size cap: Rendered (disabled), then Text",
			file("README.md", { markdownSkipped: "size" }),
			true,
			["markdown", "text"],
		],
		[
			"a CSV: Table, then Text (CAR-437)",
			file("a.csv"),
			true,
			["table", "text"],
		],
		[
			"a CSV over the size cap: Table (disabled), then Text",
			file("a.csv", { newSize: 600 * 1024 }),
			true,
			["table", "text"],
		],
		["a .ts file", file("a.ts"), true, []],
		["an unknown text file", file("notes.txt"), true, []],
		["an LFS pointer", file("a.png", { lfs: true }), true, []],
		["a submodule", file("vendor", { submodule: true }), true, []],
	] as const)("%s", (_, f, modes, ids) => {
		expect(viewOptions(f, modes).map((o) => o.id)).toEqual(ids);
	});

	it("the pressed button: Image's mode when split, else the renderer", () => {
		expect(pressedView("image", "fade", true)).toBe("fade");
		expect(pressedView("image", "fade", false)).toBe("image");
		expect(pressedView("text", "slider", true)).toBe("text");
		expect(pressedView("binary", "slider", true)).toBe("binary");
	});
});

describe("a Mermaid file (CAR-436)", () => {
	it("Rendered and Text, nothing more: the Side by side setting picks how two versions show", () => {
		expect(
			viewOptions(file("a.mmd"), false).map((o) => [o.id, o.label]),
		).toEqual([
			["mermaid", "Rendered"],
			["text", "Text"],
		]);
		expect(viewOptions(file("a.mmd"), true).map((o) => o.id)).toEqual([
			"mermaid",
			"text",
		]);
	});
});

describe("ViewSwitch", () => {
	afterEach(cleanup);

	it("icon buttons named by their tooltip, the current one pressed; a press picks", async () => {
		const onPick = vi.fn();
		render(
			<ViewSwitch
				options={viewOptions(file("a.svg"), true)}
				pressed="text"
				onPick={onPick}
			/>,
		);
		const group = screen.getByRole("group", { name: "View" });
		const buttons = [...group.querySelectorAll("button")];
		expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
			"Slider",
			"Fade",
			"Text",
		]);
		expect(buttons.map((b) => b.getAttribute("aria-pressed"))).toEqual([
			"false",
			"false",
			"true",
		]);
		for (const b of buttons) expect(b.querySelector("svg")).not.toBeNull();
		await userEvent.setup().click(screen.getByRole("button", { name: "Fade" }));
		expect(onPick).toHaveBeenCalledWith(
			expect.objectContaining({ renderer: "image", mode: "fade" }),
		);
	});

	it("a disabled Rendered says why, stays focusable and picks nothing", async () => {
		const onPick = vi.fn();
		const options = viewOptions(
			file("a.md", { markdownSkipped: "size" }),
			false,
		);
		expect(options[0]?.disabled).toBe("Too large to render");
		render(<ViewSwitch options={options} pressed="text" onPick={onPick} />);
		const rendered = screen.getByRole("button", {
			name: "Rendered: Too large to render",
		});
		expect(rendered).toHaveAttribute("aria-disabled", "true");
		await userEvent.tab();
		expect(rendered).toHaveFocus();
		expect(
			await screen.findByText("Rendered: Too large to render", {
				selector: "[role=tooltip]",
			}),
		).toBeVisible();
		await userEvent.click(rendered);
		expect(onPick).not.toHaveBeenCalled();
	});

	it("an oversized CSV's Table says why", () => {
		const options = viewOptions(file("a.csv", { oldSize: 600 * 1024 }), false);
		expect(options[0]).toMatchObject({
			renderer: "table",
			disabled: "Too large to render",
		});
		expect(options[1]?.disabled).toBeUndefined();
	});

	it("renders nothing with no options", () => {
		const { container } = render(
			<ViewSwitch options={[]} pressed="text" onPick={() => {}} />,
		);
		expect(container).toBeEmptyDOMElement();
	});
});
