import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MARIGOLD_HEX } from "../src/marigold";

const css = readFileSync(
	new URL("../../src/web/index.css", import.meta.url),
	"utf8",
);

const token = (name: string) => {
	const hex = css.match(new RegExp(`--color-${name}:\\s*(#[0-9a-f]{6})`, "i"));
	if (!hex?.[1]) throw new Error(`no --color-${name}`);
	return hex[1].toLowerCase();
};

// sRGB hex <-> OKLab (Björn Ottosson's matrices), to resolve `color-mix(in oklab, …)`.
const lin = (c: number) =>
	c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const gam = (c: number) =>
	c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
function toLab(hex: string): [number, number, number] {
	const [r, g, b] = [1, 3, 5].map((i) =>
		lin(Number.parseInt(hex.slice(i, i + 2), 16) / 255),
	) as [number, number, number];
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	];
}
function fromLab([L, a, b]: [number, number, number]): string {
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const rgb = [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
	return `#${rgb
		.map((c) =>
			Math.round(255 * gam(Math.min(1, Math.max(0, c))))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;
}
const mix = (a: string, b: string, aShare: number) => {
	const [x, y] = [toLab(a), toLab(b)];
	return fromLab(
		x.map((v, i) => v * aShare + (y[i] ?? 0) * (1 - aShare)) as never,
	);
};

describe("MARIGOLD_HEX", () => {
	it.each(["orange", "yellow", "magenta", "teal", "violet"])(
		"--color-%s is index.css's",
		(name) => {
			expect(MARIGOLD_HEX[`var(--color-${name})`]).toBe(token(name));
		},
	);

	it("--bloom-middle is orange and yellow mixed 50/50 in OKLab", () => {
		expect(MARIGOLD_HEX["var(--bloom-middle)"]).toBe(
			mix(token("orange"), token("yellow"), 0.5),
		);
	});

	it("--bloom-heart is orange 60% and violet mixed in OKLab", () => {
		expect(MARIGOLD_HEX["var(--bloom-heart)"]).toBe(
			mix(token("orange"), token("violet"), 0.6),
		);
	});

	it("index.css still mixes them that way", () => {
		expect(css).toMatch(
			/--bloom-middle:\s*color-mix\(in oklab, var\(--color-orange\), var\(--color-yellow\)\)/,
		);
		expect(css).toMatch(
			/--bloom-heart:\s*color-mix\(\s*in oklab,\s*var\(--color-orange\) 60%,\s*var\(--color-violet\)\s*\)/,
		);
	});
});
