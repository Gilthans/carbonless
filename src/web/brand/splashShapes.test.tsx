// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Splash } from "./Splash";
import {
	BRAND_COLORS,
	DRIED_COLORS,
	makeSplash,
	splashForPath,
	splashSeed,
} from "./splashShapes";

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

	it("keeps every drop's centre inside the drawing's height", () => {
		for (const path of paths) {
			const { shapes, height } = makeSplash(splashSeed(path));
			for (const s of shapes) {
				if (s.kind !== "drop") continue;
				expect(s.cy).toBeGreaterThanOrEqual(0);
				expect(s.cy).toBeLessThanOrEqual(height);
			}
		}
	});

	it("stays light: 27 shapes in whole units (a 500-file PR's headers)", () => {
		for (const path of paths) {
			const { shapes } = makeSplash(splashSeed(path));
			expect(shapes).toHaveLength(5 + 2 + 20);
			for (const s of shapes) {
				if (s.kind === "drop") {
					expect(Number.isInteger(s.cx)).toBe(true);
					expect(Number.isInteger(s.cy)).toBe(true);
				} else expect(s.d).not.toMatch(/\./);
			}
		}
	});
});

describe("splashForPath", () => {
	it("draws a path once and hands back the same drawing", () => {
		const a = splashForPath("src/cached.ts");
		expect(splashForPath("src/cached.ts")).toBe(a);
		expect(a).toEqual(makeSplash(splashSeed("src/cached.ts")));
	});

	it("keeps a path's splash and its dried stain apart (CAR-389)", () => {
		const bright = splashForPath("src/both.ts");
		const dried = splashForPath("src/both.ts", true);
		expect(dried).not.toBe(bright);
		expect(dried.dried).toBe(true);
		expect(splashForPath("src/both.ts")).toBe(bright);
		expect(splashForPath("src/both.ts", true)).toBe(dried);
	});
});

describe("Splash", () => {
	it("is hidden decoration painted only with brand tokens, never review colours", () => {
		const { container } = render(<Splash seed="src/api/client.ts" />);
		const root = container.firstElementChild as HTMLElement;
		expect(root.getAttribute("aria-hidden")).toBe("true");
		expect(root.className).toContain("pointer-events-none");
		// The band over it: decoration too.
		const band = container.querySelector("[data-testid=splash-band]");
		expect(band?.getAttribute("aria-hidden")).toBe("true");
		expect(band?.className).toContain("pointer-events-none");
		expect(band?.className).toContain("splash-band");
		const painted = [...container.querySelectorAll("path, circle")];
		expect(painted.length).toBeGreaterThan(10);
		const brand = BRAND_COLORS.map((c) => `var(--color-${c})`);
		for (const el of painted) {
			// A stroke's own colour, else its colour group's fill.
			const own = (el as SVGElement).style.stroke;
			const group = el.closest("g") as SVGGElement | null;
			const paint = own || group?.style.fill;
			expect(brand).toContain(paint);
			// Not add/del, ok/bad, warn (pending) or crossed: meaning stays theirs.
			expect(paint).not.toMatch(/ok|bad|add|del|warn|crossed|done/);
			// No raw colour attribute bypassing the tokens.
			expect(el.getAttribute("fill") ?? "none").toBe("none");
		}
	});
});

describe("makeSplash, dried (CAR-389)", () => {
	const dried = (p: string) => makeSplash(splashSeed(p), { dried: true });

	it("paints only in the ok greens, for every path", () => {
		for (let i = 0; i < 200; i++) {
			const splash = dried(`file-${i}.ts`);
			expect(splash.dried).toBe(true);
			expect(splash.colors).toEqual(DRIED_COLORS);
			for (const s of splash.shapes) expect(DRIED_COLORS).toContain(s.color);
		}
	});

	it("stays seeded by the path: the same stain every time, another per path", () => {
		for (const p of paths) expect(dried(p)).toEqual(dried(p));
		const drawn = new Set(paths.map((p) => JSON.stringify(dried(p).shapes)));
		expect(drawn.size).toBe(paths.length);
	});

	it("is the splash settled: no flung lines, fewer drops, at the splash's spots", () => {
		for (const p of paths) {
			const bright = makeSplash(splashSeed(p));
			const stain = dried(p);
			expect(stain.shapes.some((s) => s.kind === "stroke")).toBe(false);
			const spots = (s: typeof bright) =>
				s.shapes.filter((x) => x.kind === "drop").map((x) => `${x.cx},${x.cy}`);
			// Every dried drop sits where one of the splash's drops was.
			for (const spot of spots(stain)) expect(spots(bright)).toContain(spot);
			// Two pools and two drops in three: 2 + 14 of the splash's 27.
			expect(stain.shapes).toHaveLength(2 + 14);
		}
	});
});

describe("Splash, dried", () => {
	it("paints only with green tokens, as hidden decoration", () => {
		const { container } = render(<Splash seed="src/api/client.ts" dried />);
		const root = container.firstElementChild as HTMLElement;
		expect(root.dataset.variant).toBe("dried");
		expect(root.getAttribute("aria-hidden")).toBe("true");
		expect(root.className).toContain("pointer-events-none");
		const painted = [...container.querySelectorAll("path, circle")];
		expect(painted.length).toBeGreaterThan(10);
		const greens = DRIED_COLORS.map((c) => `var(--color-${c})`);
		for (const el of painted) {
			const group = el.closest("g") as SVGGElement | null;
			expect(greens).toContain(group?.style.fill);
			expect((el as SVGElement).style.stroke).toBe("");
			expect(el.getAttribute("fill") ?? "none").toBe("none");
		}
	});

	it("is bright (brand hues) when not dried", () => {
		const { container } = render(<Splash seed="src/api/client.ts" />);
		expect((container.firstElementChild as HTMLElement).dataset.variant).toBe(
			"bright",
		);
	});
});
