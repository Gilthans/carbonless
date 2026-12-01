// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Calavera, SkullGlyph } from "./Calavera";

afterEach(cleanup);

describe("Calavera", () => {
	it("is decoration: hidden from assistive tech, no pointer events", () => {
		render(<Calavera />);
		const art = screen.getByTestId("calavera");
		expect(art).toHaveAttribute("aria-hidden", "true");
		expect(art).toHaveAttribute("focusable", "false");
		expect(art.getAttribute("class")).toContain("pointer-events-none");
		expect(art.textContent).toBe("");
	});

	it("takes its size, keeping its proportions", () => {
		render(<Calavera size={140} />);
		const art = screen.getByTestId("calavera");
		expect(art).toHaveAttribute("width", "140");
		expect(art).toHaveAttribute("height", "130");
	});

	it("has the magnifier for an empty answer, and a cracked lens with no handle for an error", () => {
		render(
			<>
				<Calavera />
				<Calavera face="lost" />
			</>,
		);
		const [empty, lost] = screen.getAllByTestId("calavera");
		expect(empty).toHaveAttribute("data-face", "empty");
		expect(lost).toHaveAttribute("data-face", "lost");
		const lensStrokes = (el: Element | undefined) =>
			el?.querySelectorAll('[stroke^="url(#"]').length ?? 0;
		expect(lensStrokes(empty)).toBe(2);
		expect(lensStrokes(lost)).toBe(0);
		expect(lost?.innerHTML).not.toBe(empty?.innerHTML);
	});

	it("gives each copy its own gradient, so two on a page never share one", () => {
		render(
			<>
				<Calavera />
				<Calavera />
			</>,
		);
		const ids = screen
			.getAllByTestId("calavera")
			.map((svg) => svg.querySelector("linearGradient")?.id);
		expect(new Set(ids).size).toBe(2);
		for (const svg of screen.getAllByTestId("calavera")) {
			const id = svg.querySelector("linearGradient")?.id;
			for (const el of svg.querySelectorAll('[stroke^="url(#"]')) {
				expect(el.getAttribute("stroke")).toBe(`url(#${id})`);
			}
		}
	});

	it("uses the design tokens, never raw colours", () => {
		render(
			<>
				<Calavera />
				<Calavera face="lost" />
				<SkullGlyph />
			</>,
		);
		for (const el of document.querySelectorAll("svg, svg *")) {
			for (const attr of ["fill", "stroke", "stop-color"]) {
				const v = el.getAttribute(attr);
				if (v === null) continue;
				expect(v).toMatch(/^(none|currentColor|url\(#.+\))$/);
			}
		}
	});
});

describe("SkullGlyph", () => {
	it("is 1em in the text's colour, hidden from assistive tech", () => {
		render(
			<p>
				<SkullGlyph />
				None
			</p>,
		);
		const glyph = screen.getByTestId("skull-glyph");
		expect(glyph).toHaveAttribute("aria-hidden", "true");
		expect(glyph).toHaveAttribute("width", "1em");
		expect(glyph).toHaveAttribute("height", "1em");
		expect(glyph).toHaveAttribute("fill", "currentColor");
		// The text beside it reads exactly as before.
		expect(screen.getByText("None").textContent).toBe("None");
	});
});
