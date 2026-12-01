// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { BrushStroke } from "./BrushStroke";

afterEach(cleanup);

it("is decoration: hidden from assistive tech, never takes a click", () => {
	const { container } = render(<BrushStroke className="h-3" />);
	const svg = container.querySelector("svg");
	expect(svg?.getAttribute("aria-hidden")).toBe("true");
	expect(svg?.getAttribute("class")).toContain("pointer-events-none");
	expect(svg?.getAttribute("class")).toContain("h-3");
});

it("each stroke fills from its own gradient, in the brand tokens only", () => {
	const { container } = render(
		<>
			<BrushStroke />
			<BrushStroke />
			<BrushStroke />
		</>,
	);
	const ids = [...container.querySelectorAll("linearGradient")].map(
		(g) => g.id,
	);
	expect(new Set(ids).size).toBe(3);
	for (const [i, svg] of [...container.querySelectorAll("svg")].entries()) {
		expect(svg.querySelector("path")?.getAttribute("fill")).toBe(
			`url(#${ids[i]})`,
		);
	}
	// No raw colour: every paint is a brand token.
	expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,6}\b/i);
	for (const stop of container.querySelectorAll("stop"))
		expect(stop.getAttribute("style")).toMatch(/var\(--color-/);
});

it("paints every shape from a token the theme defines", () => {
	// A Tailwind colour class with no `--color-*` token emits no rule: the
	// shape would quietly not paint (the theme starts from `--color-*: initial`).
	const css = readFileSync(join(process.cwd(), "src/web/index.css"), "utf8");
	const tokens = new Set(
		[...css.matchAll(/--color-([\w-]+):/g)].map((m) => m[1]),
	);
	const { container } = render(<BrushStroke />);
	const shapes = container.querySelectorAll("path, circle");
	expect(shapes.length).toBe(5);
	for (const shape of shapes) {
		const fill = shape.getAttribute("fill");
		const style = shape.getAttribute("style") ?? "";
		const cls = shape.getAttribute("class") ?? "";
		const used = [
			...style.matchAll(/var\(--color-([\w-]+)\)/g),
			...cls.matchAll(/\b(?:fill|stroke)-([a-z-]+?)(?:\/\d+)?(?:\s|$)/g),
		].map((m) => m[1]);
		if (fill?.startsWith("url(#")) continue;
		expect(used.length, shape.outerHTML).toBeGreaterThan(0);
		for (const t of used) expect(tokens, t).toContain(t);
	}
});
