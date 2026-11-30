/**
 * Renders the PNG icons from src/web/brand/mark.svg (committed; rerun after
 * changing the mark): `pnpm icons`.
 * - crb's favicons and home-screen icons, into src/web/public;
 * - the Chrome extension's toolbar icons, into extension/icons: `default-*`
 *   (greyed: EXTENSION_DEFAULT_FILTER) shows everywhere, `lit-*` (full
 *   colour) on a GitHub PR page and as the store/manifest icon.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const web = resolve(import.meta.dirname, "../src/web");
const extensionIcons = resolve(import.meta.dirname, "../extension/icons");
const svg = readFileSync(resolve(web, "brand/mark.svg")).toString("base64");
const src = `data:image/svg+xml;base64,${svg}`;

/** The app's surface token (`--color-surface`, src/web/index.css). */
const SURFACE = "#12141f";

/** The extension's default (not on a PR page) icon: a greyed mark. */
const EXTENSION_DEFAULT_FILTER = "grayscale(1)";
const EXTENSION_DEFAULT_OPACITY = 0.62;

/** [path, size, background, padding, CSS filter, opacity] */
type Icon = [string, number, string | null, number, string, number];

/**
 * The home-screen icons sit on the app's surface. A maskable icon keeps the
 * mark inside the central 80% (Android's safe zone, which a launcher's
 * circle or squircle never crops).
 */
const ICONS: Icon[] = [
	[resolve(web, "public/favicon-16.png"), 16, null, 0, "none", 1],
	[resolve(web, "public/favicon-32.png"), 32, null, 0, "none", 1],
	[resolve(web, "public/apple-touch-icon.png"), 180, SURFACE, 0.14, "none", 1],
	[resolve(web, "public/icon-192.png"), 192, SURFACE, 0.14, "none", 1],
	[resolve(web, "public/icon-512.png"), 512, SURFACE, 0.14, "none", 1],
	[resolve(web, "public/icon-maskable-512.png"), 512, SURFACE, 0.22, "none", 1],
	...[16, 32, 48, 128].flatMap((size): Icon[] => [
		[
			resolve(extensionIcons, `default-${size}.png`),
			size,
			null,
			0,
			EXTENSION_DEFAULT_FILTER,
			EXTENSION_DEFAULT_OPACITY,
		],
		[resolve(extensionIcons, `lit-${size}.png`), size, null, 0, "none", 1],
	]),
];

const browser = await chromium.launch();
try {
	for (const [path, size, background, padding, filter, opacity] of ICONS) {
		const page = await browser.newPage({
			viewport: { width: size, height: size },
		});
		const pad = Math.round(size * padding);
		await page.setContent(
			`<body style="margin:0;background:${background ?? "transparent"}">` +
				`<img src="${src}" style="display:block;width:${size - 2 * pad}px;height:${size - 2 * pad}px;margin:${pad}px;filter:${filter};opacity:${opacity}"></body>`,
		);
		await page.locator("img").evaluate((img: HTMLImageElement) => img.decode());
		await page.screenshot({ path, omitBackground: background === null });
		await page.close();
	}
} finally {
	await browser.close();
}
