/// <reference types="chrome" />
/**
 * Update now (CAR-370) from crb's Global settings, with the test build's
 * stand-in for Chrome's update calls (`__crbTestUpdates`: the store can't
 * be reached from a test): Check for update and its outcomes, a waiting
 * update's badge and Update, and what's new after an update.
 */
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { advanceUntilVisible, installClock } from "../../e2e/fixtures";
import {
	type ReleaseNotesFile,
	splitNote,
} from "../../src/shared/releaseNotes";
import { type Ext, expect, extensionSection, test, VERSION } from "./fixtures";

/** A version above this build's. */
const NEWER = VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));

/** Global settings on the test's crb, with the extension connected to it. */
async function connectedSettings(
	page: Page,
	ext: Ext,
	url: string,
): Promise<ReturnType<typeof extensionSection>> {
	const origin = new URL(url).origin;
	// The shared crb serve is keyless (loopback).
	await ext.connectTo(origin, null);
	await page.goto(`${origin}/settings`);
	const section = extensionSection(page);
	await expect(section.getByTestId("ext-connected")).toBeVisible();
	return section;
}

/** The next check()'s answer (src/updates.test-impl.ts). */
const nextCheck = (ext: Ext, result: "no_update" | "throttled" | "error") =>
	ext.run((r) => globalThis.__crbTestUpdates?.next(r), result);

test("Check for update: up to date, try again later, update failed, each from one check", async ({
	page,
	pr,
	startCrb,
	ext,
}) => {
	await pr();
	const section = await connectedSettings(page, ext, (await startCrb()).url);
	const check = section.getByRole("button", { name: "Check for update" });
	const outcome = section.getByTestId("ext-outcome");
	const cases = [
		["no_update", "Up to date"],
		["throttled", "Try again later"],
		["error", "Update failed"],
	] as const;
	for (const [i, [result, text]] of cases.entries()) {
		await nextCheck(ext, result);
		await check.click();
		await expect(outcome).toHaveText(text);
		expect(await ext.counts()).toEqual({ checks: i + 1, reloads: 0 });
	}
	// Nothing waits: the badge stays clear.
	expect(await ext.run(() => chrome.action.getBadgeText({}), null)).toBe("");
});

test("a downloaded update waits: the update in the title, ready in settings, and Update reloads into it", async ({
	page,
	pr,
	startCrb,
	ext,
}) => {
	await installClock(page);
	await pr();
	const section = await connectedSettings(page, ext, (await startCrb()).url);
	// Chrome holds back a downloaded version (onUpdateAvailable).
	await ext.run((v) => globalThis.__crbTestUpdates?.available(v), NEWER);
	await expect
		.poll(() =>
			ext.run(
				async () => ({
					text: await chrome.action.getBadgeText({}),
					title: await chrome.action.getTitle({}),
				}),
				null,
			),
		)
		.toEqual({
			text: "",
			// (the turn count's own words may follow: loading, a count…)
			title: expect.stringContaining(`Update ready: ${NEWER} · Open in crb`),
		});
	expect((await ext.stored()).waiting).toBe(NEWER);

	// Settings asks again when its tab regains focus.
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	const ready = section.getByTestId("ext-update");
	await expect(ready).toContainText(NEWER);
	await expect(ready).toContainText("ready");
	// The ↑ row replaces Check for update.
	await expect(
		section.getByRole("button", { name: "Check for update" }),
	).toHaveCount(0);

	await ready.getByRole("button", { name: "Update" }).click();
	await expect(
		ready.getByRole("status", { name: "Updating the extension" }),
	).toBeVisible();
	// It reloads into the waiting version at once: no check.
	await expect.poll(() => ext.counts()).toEqual({ checks: 0, reloads: 1 });

	// The test build's reload only counts: the extension comes back on the
	// same version, which settings says once it is done asking. The clock
	// held from here (advanceUntilVisible's contract): only the test moves
	// it through the 60 status polls.
	await page.clock.pauseAt(Date.now() + 1_000);
	await advanceUntilVisible(page, section.getByTestId("ext-outcome"), {
		stepMs: 1000,
		maxMs: 70_000,
	});
	await expect(section.getByTestId("ext-outcome")).toHaveText(
		"Update didn't apply",
	);
	expect((await ext.counts()).reloads).toBe(1);
});

test("after an update: what's new since the version before, until dismissed in this browser", async ({
	page,
	pr,
	startCrb,
	ext,
}) => {
	const notes = JSON.parse(
		readFileSync(
			new URL(`../release-notes/${VERSION}.json`, import.meta.url),
			"utf8",
		),
	) as ReleaseNotesFile;
	const first = notes.notes[0];
	if (!first) throw new Error(`release-notes/${VERSION}.json has no note`);
	// As onInstalled (reason "update") records it.
	await ext.store({ previous: "0.0.1" });
	await pr();
	const section = await connectedSettings(page, ext, (await startCrb()).url);
	const whatsNew = section.getByTestId("ext-whats-new");
	await expect(whatsNew).toContainText(`v${VERSION}`);
	// The bundled notes (dist/extension-notes.json, from crb's build).
	await expect(whatsNew).toContainText(
		splitNote(first.text).first.replace(/\.$/, ""),
	);

	await whatsNew.getByRole("button", { name: "Dismiss" }).click();
	await expect(whatsNew).toHaveCount(0);
	await page.reload();
	await expect(section.getByTestId("ext-connected")).toBeVisible();
	await expect(whatsNew).toHaveCount(0);
});
