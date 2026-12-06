// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RendererFile } from "./index";
import {
	diagramModesOf,
	pressedView,
	ViewSwitch,
	viewOptions,
} from "./ViewSwitch";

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

describe("a Mermaid file's modes (CAR-436)", () => {
	it("two versions: Inline and Side by side, then Text; one version: Rendered", () => {
		const mmd = file("a.mmd");
		expect(viewOptions(mmd, false, true).map((o) => [o.id, o.label])).toEqual([
			["inline", "Inline"],
			["split", "Side by side"],
			["text", "Text"],
		]);
		expect(viewOptions(mmd, false).map((o) => o.id)).toEqual([
			"mermaid",
			"text",
		]);
		expect(
			viewOptions(mmd, false, true).every(
				(o) => o.renderer !== "mermaid" || o.diagramMode === o.id,
			),
		).toBe(true);
	});

	it("modes from the file's facts: two versions, or the since view", () => {
		expect(diagramModesOf({ status: "modified" }, false)).toBe(true);
		expect(diagramModesOf({ status: "added" }, false)).toBe(false);
		expect(diagramModesOf({ status: "deleted" }, false)).toBe(false);
		expect(diagramModesOf({ status: "renamed", sameBlob: true }, false)).toBe(
			false,
		);
		// The since view asks for both sides whatever the full diff says.
		expect(diagramModesOf({ status: "added" }, true)).toBe(true);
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

	it("renders nothing with no options", () => {
		const { container } = render(
			<ViewSwitch options={[]} pressed="text" onPick={() => {}} />,
		);
		expect(container).toBeEmptyDOMElement();
	});
});
