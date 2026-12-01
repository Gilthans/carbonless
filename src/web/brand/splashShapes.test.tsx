// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Splash } from "./Splash";
import { BRAND_COLORS, makeSplash, splashSeed } from "./splashShapes";

const paths = [
	"src/api/client.ts",
	"src/api/legacy-xml.ts",
	"assets/logo.png",
	"README.md",
	"a",
	"",
	"src/util/strings.ts → src/util/text.ts",
	"日本語/ファイル.ts",
];

describe("makeSplash", () => {
	it("draws the same splash for the same path every time", () => {
		for (const path of paths) {
			expect(makeSplash(splashSeed(path))).toEqual(
				makeSplash(splashSeed(path)),
			);
		}
	});

	it("draws different splashes for different paths", () => {
		const drawn = new Set(
			paths.map((p) => JSON.stringify(makeSplash(splashSeed(p)).shapes)),
		);
		expect(drawn.size).toBe(paths.length);
		// Neighbouring names too (one letter apart).
		expect(makeSplash(splashSeed("src/a.ts"))).not.toEqual(
			makeSplash(splashSeed("src/b.ts")),
		);
	});

	it("paints in three distinct brand hues picked by the seed", () => {
		const palettes = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const splash = makeSplash(splashSeed(`file-${i}.ts`));
			expect(splash.colors).toHaveLength(3);
			expect(new Set(splash.colors).size).toBe(3);
			for (const c of splash.colors) expect(BRAND_COLORS).toContain(c);
			for (const s of splash.shapes) expect(splash.colors).toContain(s.color);
			palettes.add(splash.colors.join(" "));
		}
		// Every hue leads a palette for some path.
		expect(palettes.size).toBe(BRAND_COLORS.length);
	});

	it("seeds within the generator's range (never 0, which would draw one spot)", () => {
		for (const p of paths) {
			const seed = splashSeed(p);
			expect(seed).toBeGreaterThanOrEqual(1);
			expect(seed).toBeLessThan(2147483647);
		}
	});

	it("keeps every drop and blob centre inside the drawing's height", () => {
		const { shapes, height } = makeSplash(splashSeed("src/api/client.ts"));
		for (const s of shapes) {
			if (s.kind === "drop") {
				expect(s.cy).toBeGreaterThanOrEqual(0);
				expect(s.cy).toBeLessThanOrEqual(height);
			}
		}
	});
});

describe("Splash", () => {
	it("is hidden decoration painted only with brand tokens, never review colours", () => {
		const { container } = render(<Splash seed="src/api/client.ts" />);
		const root = container.firstElementChild as HTMLElement;
		expect(root.getAttribute("aria-hidden")).toBe("true");
		expect(root.className).toContain("pointer-events-none");
		const painted = [...container.querySelectorAll("path, circle")];
		expect(painted.length).toBeGreaterThan(10);
		const brand = BRAND_COLORS.map((c) => `var(--color-${c})`);
		for (const el of painted) {
			const style = (el as SVGElement).style;
			const paint =
				style.fill && style.fill !== "none" ? style.fill : style.stroke;
			expect(brand).toContain(paint);
			// Not add/del, ok/bad, warn (pending) or crossed: meaning stays theirs.
			expect(paint).not.toMatch(/ok|bad|add|del|warn|crossed|done/);
			// No raw colour attribute bypassing the tokens.
			expect(el.getAttribute("fill") ?? "none").toBe("none");
		}
	});
});
