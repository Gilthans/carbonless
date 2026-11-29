/**
 * Renders the PNG favicons from src/web/brand/mark.svg into src/web/public
 * (committed; rerun after changing the mark): `pnpm icons`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const web = resolve(import.meta.dirname, "../src/web");
const svg = readFileSync(resolve(web, "brand/mark.svg")).toString("base64");
const src = `data:image/svg+xml;base64,${svg}`;

/** The app's surface token (`--color-surface`, src/web/index.css). */
const SURFACE = "#12141f";

/**
 * [file, size, background, padding] — the home-screen icons sit on the app's
 * surface. A maskable icon keeps the mark inside the central 80% (Android's
 * safe zone, which a launcher's circle or squircle never crops).
 */
const ICONS: [string, number, string | null, number][] = [
	["favicon-16.png", 16, null, 0],
	["favicon-32.png", 32, null, 0],
	["apple-touch-icon.png", 180, SURFACE, 0.14],
	["icon-192.png", 192, SURFACE, 0.14],
	["icon-512.png", 512, SURFACE, 0.14],
	["icon-maskable-512.png", 512, SURFACE, 0.22],
];

const browser = await chromium.launch();
try {
	for (const [file, size, background, padding] of ICONS) {
		const page = await browser.newPage({
			viewport: { width: size, height: size },
		});
		const pad = Math.round(size * padding);
		await page.setContent(
			`<body style="margin:0;background:${background ?? "transparent"}">` +
				`<img src="${src}" style="display:block;width:${size - 2 * pad}px;height:${size - 2 * pad}px;margin:${pad}px"></body>`,
		);
		await page.locator("img").evaluate((img: HTMLImageElement) => img.decode());
		await page.screenshot({
			path: resolve(web, "public", file),
			omitBackground: background === null,
		});
		await page.close();
	}
} finally {
	await browser.close();
}
