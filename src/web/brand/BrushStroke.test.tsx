// @vitest-environment jsdom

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
