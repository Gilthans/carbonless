/**
 * Renders the PNG icons (committed; rerun after changing an SVG):
 * `pnpm icons`.
 * - crb's favicons and home-screen icons, from src/web/brand/mark.svg,
 *   into src/web/public;
 * - the Chrome extension's icons, into extension/icons: `default-*` (from
 *   extension/icons/src/regular.svg) shows everywhere, `lit-*` (from
 *   lit.svg: the same mark, plus lines and a glow) on a GitHub PR page,
 *   and `store-*` (the plain brand mark) is the manifest's and the store's
 *   icon.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const web = resolve(import.meta.dirname, "../src/web");
const extensionIcons = resolve(import.meta.dirname, "../extension/icons");
const svgUrl = (path: string) =>
	`data:image/svg+xml;base64,${readFileSync(path).toString("base64")}`;

const MARK = svgUrl(resolve(web, "brand/mark.svg"));
const REGULAR = svgUrl(resolve(extensionIcons, "src/regular.svg"));
const LIT = svgUrl(resolve(extensionIcons, "src/lit.svg"));

/** The app's surface token (`--color-surface`, src/web/index.css). */
const SURFACE = "#12141f";

/** The extension's regular icon (not on a PR page): toned down. */
const EXTENSION_REGULAR_FILTER = "saturate(.72) brightness(.92)";
/** The extension's lit icon (on a PR page): turned up. */
const EXTENSION_LIT_FILTER = "saturate(1.35)";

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
			REGULAR,
			null,
			0,
			EXTENSION_REGULAR_FILTER,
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
