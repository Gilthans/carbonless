/**
 * Global settings' "Browser extension" (CAR-370) in a browser without the
 * extension: a spinner while its bridge is asked, then "not installed",
 * never an empty or "not installed" section while it waits (principle 8,
 * RF4); on a phone, the desktop-only line, within the width. The
 * extension's own specs (connected, Connect, Update) are the `extension`
 * project's (extension/e2e).
 */
import { expectNoPageOverflow, tapHeight } from "./files-ui";
import { advanceUntilVisible, expect, installClock, test } from "./fixtures";

test("without the extension: a spinner while it is asked, then not installed, with no Install until the store listing exists", async ({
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
	await expect(section.getByTestId("ext-not-installed")).toHaveCount(0);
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
	// STORE_URL is unset until the listing is published.
	await expect(section.getByTestId("ext-install")).toHaveCount(0);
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
	expect(await tapHeight(line)).toBeGreaterThanOrEqual(40);
	await expectNoPageOverflow(page);
});
