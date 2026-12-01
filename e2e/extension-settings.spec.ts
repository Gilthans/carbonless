/**
 * Global settings' "Browser extension" (CAR-370) in a browser without the
 * extension, first on the page: what it does, a spinner while its bridge
 * is asked, then "not installed" with Install (the store listing), never
 * an empty or "not installed" section while it waits (principle 8, RF4);
 * on a phone, the desktop-only line, within the width. The
 * extension's own specs (connected, Connect, Update) are the `extension`
 * project's (extension/e2e).
 */

import type { Page } from "@playwright/test";
import { EXTENSION_ID } from "../src/shared/extension";
import { expectNoPageOverflow, tapHeight } from "./files-ui";
import { advanceUntilVisible, expect, installClock, test } from "./fixtures";

const ABOUT = "Lights up on GitHub PRs; one click opens the PR in crb.";

/** The extension's section comes before Version. */
async function expectAboveVersion(page: Page) {
	const ext = await page
		.getByTestId("settings-browser extension")
		.boundingBox();
	const version = await page.getByTestId("settings-version").boundingBox();
	expect(ext && version && ext.y + ext.height <= version.y).toBe(true);
}

test("without the extension: above Version, what it does, a spinner while it is asked, then not installed with Install", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(isMobile, "a phone asks no extension: the next test");
	await pr();
	const origin = new URL((await startCrb()).url).origin;
	// The page's clock held: the bridge's wait for an answer (no extension
	// answers here) passes only as the test moves it.
	await installClock(page);
	await page.clock.pauseAt(Date.now() + 1_000);
	await page.goto(`${origin}/settings`);
	const section = page.getByTestId("settings-browser extension");
	await expect(
		section.getByRole("status", { name: "Asking the extension" }),
	).toBeVisible();
	await expect(section).toHaveAttribute("aria-busy", "true");
	await expect(section.getByTestId("ext-about")).toHaveText(ABOUT);
	await expect(section.getByTestId("ext-not-installed")).toHaveCount(0);
	await expect(section.getByTestId("ext-install")).toHaveCount(0);
	await expect(section.getByTestId("ext-connect")).toHaveCount(0);

	await advanceUntilVisible(page, section.getByTestId("ext-not-installed"), {
		stepMs: 500,
		maxMs: 12_000,
	});
	await expect(
		section.getByRole("status", { name: "Asking the extension" }),
	).toHaveCount(0);
	await expect(section).not.toHaveAttribute("aria-busy", "true");
	await expect(section.getByTestId("ext-not-installed")).toContainText(
		"Not installed",
	);
	await expect(section.getByTestId("ext-about")).toHaveText(ABOUT);
	// Install: the store listing (it answers once the listing is public).
	const install = section.getByTestId("ext-install");
	await expect(install).toHaveText("Install");
	await expect(install).toHaveAttribute(
		"href",
		`https://chromewebstore.google.com/detail/${EXTENSION_ID}`,
	);
	await expect(install).toHaveAttribute("target", "_blank");
	await expect(install).toHaveAttribute("rel", /noopener/);
	expect(await tapHeight(install)).toBeGreaterThanOrEqual(40);
	await expect(page.getByTestId("settings-version")).toBeVisible();
	await expectAboveVersion(page);
	// The bridge frame is gone once it gave up.
	await expect(page.locator("iframe[data-crb-ext-bridge]")).toHaveCount(0);
});

test("on a phone: desktop Chrome only, within the width", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	test.skip(!isMobile, "the phone's line");
	await pr();
	const origin = new URL((await startCrb()).url).origin;
	await page.goto(`${origin}/settings`);
	const section = page.getByTestId("settings-browser extension");
	const line = section.getByTestId("ext-desktop-only");
	await expect(line).toContainText("Desktop Chrome only");
	await expect(
		line.getByRole("img", { name: "Desktop Chrome only" }),
	).toBeVisible();
	// No bridge asked, no spinner, no Connect.
	await expect(page.locator("iframe[data-crb-ext-bridge]")).toHaveCount(0);
	await expect(section.getByRole("status")).toHaveCount(0);
	await expect(section.getByTestId("ext-connect")).toHaveCount(0);
	await expect(section.getByTestId("ext-install")).toHaveCount(0);
	await expect(section.getByTestId("ext-about")).toHaveCount(0);
	expect(await tapHeight(line)).toBeGreaterThanOrEqual(40);
	await expect(page.getByTestId("settings-version")).toBeVisible();
	await expectAboveVersion(page);
	await expectNoPageOverflow(page);
});
