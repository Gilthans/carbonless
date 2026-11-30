/**
 * Renders the PNG icons from src/web/brand/mark.svg (committed; rerun after
 * changing the mark): `pnpm icons`.
 * - crb's favicons and home-screen icons, into src/web/public;
 * - the Chrome extension's toolbar icons, into extension/icons:
 *   `default-*` (the mark, toned down: EXTENSION_DEFAULT_FILTER) shows
 *   everywhere; `lit-*` (the mark, smaller, with gold lines and a glow:
 *   EXTENSION_LIT_*) on a GitHub PR page; `store-*` (the plain mark) is
 *   the manifest's and the store's icon. Provisional art: the constants
 *   below are the choices.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const web = resolve(import.meta.dirname, "../src/web");
const extensionIcons = resolve(import.meta.dirname, "../extension/icons");
const markSvg = readFileSync(resolve(web, "brand/mark.svg"), "utf8");
const dataUrl = (svg: string) =>
	`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

/** The app's surface token (`--color-surface`, src/web/index.css). */
const SURFACE = "#12141f";

/** The extension's regular icon (not on a PR page): the mark, toned down. */
const EXTENSION_DEFAULT_FILTER = "saturate(.72) brightness(.92)";

/** The lit icon (on a PR page), in the mark's 32-unit viewBox. */
const EXTENSION_LIT_GOLD = "#FFC93C";
const EXTENSION_LIT_SCALE = 0.66;
/** Keeps the scaled mark centred. */
const EXTENSION_LIT_SHIFT = 6.04;
/** The lens centre, once scaled: where the lines radiate from. */
const EXTENSION_LIT_CENTRE = 14.95;
const EXTENSION_LIT_RADII = [10.6, 14.6];
/** Degrees; the handle sits at 45°, so it has none. */
const EXTENSION_LIT_ANGLES = [0, -45, -90, -135, 180, 135, 90];
const EXTENSION_LIT_LINE_WIDTH = 1.9;
const EXTENSION_LIT_GLOW_BLUR = 1.1;
const EXTENSION_LIT_GLOW_OPACITY = 0.95;
const EXTENSION_LIT_FILTER = "saturate(1.35)";

/** The mark's drawing, without its <svg> wrapper and title. */
const markInner = markSvg
	.replace(/^[\s\S]*?<svg[^>]*>/, "")
	.replace(/<\/svg>\s*$/, "")
	.replace(/<title>[\s\S]*?<\/title>/, "");

function litSvg(): string {
	const c = EXTENSION_LIT_CENTRE;
	const [r1 = 0, r2 = 0] = EXTENSION_LIT_RADII;
	const at = (r: number, deg: number) => {
		const a = (deg * Math.PI) / 180;
		return [c + r * Math.cos(a), c + r * Math.sin(a)].map((n) => n.toFixed(2));
	};
	const lines = EXTENSION_LIT_ANGLES.map((deg) => {
		const [x1, y1] = at(r1, deg);
		const [x2, y2] = at(r2, deg);
		return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${EXTENSION_LIT_GOLD}" stroke-width="${EXTENSION_LIT_LINE_WIDTH}" stroke-linecap="round"/>`;
	}).join("");
	return (
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
		`<defs><filter id="glow" x="-40%" y="-40%" width="180%" height="180%">` +
		`<feGaussianBlur in="SourceAlpha" stdDeviation="${EXTENSION_LIT_GLOW_BLUR}" result="b"/>` +
		`<feFlood flood-color="${EXTENSION_LIT_GOLD}" flood-opacity="${EXTENSION_LIT_GLOW_OPACITY}"/>` +
		`<feComposite in2="b" operator="in" result="g"/>` +
		`<feMerge><feMergeNode in="g"/><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>` +
		`</filter></defs>` +
		`<g filter="url(#glow)">${lines}` +
		`<g transform="translate(${EXTENSION_LIT_SHIFT} ${EXTENSION_LIT_SHIFT}) scale(${EXTENSION_LIT_SCALE})">${markInner}</g>` +
		`</g></svg>`
	);
}

const MARK = dataUrl(markSvg);
const LIT = dataUrl(litSvg());

/** [path, size, image, background, padding, CSS filter] */
type Icon = [string, number, string, string | null, number, string];

/**
 * The home-screen icons sit on the app's surface. A maskable icon keeps the
 * mark inside the central 80% (Android's safe zone, which a launcher's
 * circle or squircle never crops).
 */
const ICONS: Icon[] = [
	[resolve(web, "public/favicon-16.png"), 16, MARK, null, 0, "none"],
	[resolve(web, "public/favicon-32.png"), 32, MARK, null, 0, "none"],
	[
		resolve(web, "public/apple-touch-icon.png"),
		180,
		MARK,
		SURFACE,
		0.14,
		"none",
	],
	[resolve(web, "public/icon-192.png"), 192, MARK, SURFACE, 0.14, "none"],
	[resolve(web, "public/icon-512.png"), 512, MARK, SURFACE, 0.14, "none"],
	[
		resolve(web, "public/icon-maskable-512.png"),
		512,
		MARK,
		SURFACE,
		0.22,
		"none",
	],
	...[16, 32, 48, 128].flatMap((size): Icon[] => [
		[
			resolve(extensionIcons, `default-${size}.png`),
			size,
			MARK,
			null,
			0,
			EXTENSION_DEFAULT_FILTER,
		],
		[
			resolve(extensionIcons, `lit-${size}.png`),
			size,
			LIT,
			null,
			0,
			EXTENSION_LIT_FILTER,
		],
		[resolve(extensionIcons, `store-${size}.png`), size, MARK, null, 0, "none"],
	]),
];

const browser = await chromium.launch();
try {
	for (const [path, size, src, background, padding, filter] of ICONS) {
		const page = await browser.newPage({
			viewport: { width: size, height: size },
		});
		const pad = Math.round(size * padding);
		await page.setContent(
			`<body style="margin:0;background:${background ?? "transparent"}">` +
				`<img src="${src}" style="display:block;width:${size - 2 * pad}px;height:${size - 2 * pad}px;margin:${pad}px;filter:${filter}"></body>`,
		);
		await page.locator("img").evaluate((img: HTMLImageElement) => img.decode());
		await page.screenshot({ path, omitBackground: background === null });
		await page.close();
	}
} finally {
	await browser.close();
}
