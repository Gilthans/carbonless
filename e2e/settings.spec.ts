import type { Locator, Page } from "@playwright/test";
import { expectNoPageOverflow } from "./files-ui";
import { expect, expectFiligree, reviewPage, test } from "./fixtures";

test("Settings sits in the app bar, compact header included, and switches hidden characters", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr();
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	const section = page.getByRole("region", { name: "a.txt" });
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(section.locator('[data-inv="eol"]').first()).toBeAttached();
	// The old toggle is gone from Files: Settings replaces it.
	await expect(
		page.getByRole("button", { name: "Show all characters" }),
	).toHaveCount(0);

	const gear = page
		.getByTestId("app-header-row")
		.getByRole("button", { name: "Settings" });
	const box = await gear.boundingBox();
	expect(box?.height).toBeGreaterThanOrEqual(40);
	expect(box?.width).toBeGreaterThanOrEqual(40);
	if (!isMobile) {
		await gear.hover();
		// The tip repeats the name, so it's hidden from the accessibility tree.
		await expect(
			page.locator("[role=tooltip]:not([hidden])", { hasText: "Settings" }),
		).toBeVisible();
	}
	await gear.click();
	const dialog = page.getByRole("dialog", { name: "Settings" });
	await expect(dialog).toBeVisible();
	await expectFiligree(
		dialog.getByRole("heading", { level: 2 }),
		"Settings",
		isMobile ? dialog.getByRole("button", { name: "Close" }) : undefined,
	);
	const toggle = dialog.getByRole("switch", { name: "Show hidden characters" });
	await expect(toggle).toHaveAttribute("aria-checked", "true");
	expect((await toggle.boundingBox())?.height).toBeGreaterThanOrEqual(40);
	const d = await dialog.boundingBox();
	if (isMobile) {
		// A bottom sheet on a phone.
		expect((d?.y ?? 0) + (d?.height ?? 0)).toBeGreaterThan(770);
		expect(d?.width).toBeGreaterThan(350);
	} else {
		// A popover under the gear.
		expect(d?.y).toBeGreaterThan((box?.y ?? 0) + (box?.height ?? 0) - 1);
	}
	const shots = process.env.DESIGN_SHOTS;
	if (shots) {
		await page.screenshot({
			path: `${shots}/settings-${isMobile ? "phone" : "desktop"}.png`,
		});
	}
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-checked", "false");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(gear).toBeFocused();
	await expect(section.locator('[data-inv="eol"]')).toHaveCount(0);
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);

	// Still there in the compact sticky header, deep in the page.
	await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
	await expect(gear).toBeInViewport();
	await gear.click();
	await expect(toggle).toHaveAttribute("aria-checked", "false");
	await toggle.click();
	await expect(toggle).toHaveAttribute("aria-checked", "true");
	if (isMobile) {
		// A tap on the sheet's backdrop closes it.
		await page.mouse.click(180, 60);
		await expect(dialog).toBeHidden();
		await expect(gear).toHaveAttribute("aria-expanded", "false");
	} else {
		// A click outside closes the popover.
		await page.mouse.click(10, 500);
		await expect(dialog).toBeHidden();
	}
});

test("Ignore whitespace sits under hidden characters, off by default, and is remembered", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr();
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	const gear = page
		.getByTestId("app-header-row")
		.getByRole("button", { name: "Settings" });
	await gear.click();
	const dialog = page.getByRole("dialog", { name: "Settings" });
	const hidden = dialog.getByRole("switch", { name: "Show hidden characters" });
	const whitespace = dialog.getByRole("switch", { name: "Ignore whitespace" });
	await expect(whitespace).toHaveAttribute("aria-checked", "false");
	const h = await hidden.boundingBox();
	const w = await whitespace.boundingBox();
	expect(w?.y).toBeGreaterThanOrEqual((h?.y ?? 0) + (h?.height ?? 0) - 1);
	expect(w?.height).toBeGreaterThanOrEqual(40);
	await whitespace.click();
	await expect(whitespace).toHaveAttribute("aria-checked", "true");
	await expect(hidden).toHaveAttribute("aria-checked", "true");
	await page.reload();
	await gear.click();
	await expect(whitespace).toHaveAttribute("aria-checked", "true");
	await expect(hidden).toHaveAttribute("aria-checked", "true");
	await whitespace.click();
	await expect(whitespace).toHaveAttribute("aria-checked", "false");
});

test("Side by side is the third switch, under Ignore whitespace, off by default, and is remembered", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr();
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	const gear = page
		.getByTestId("app-header-row")
		.getByRole("button", { name: "Settings" });
	await gear.click();
	const dialog = page.getByRole("dialog", { name: "Settings" });
	const switches = dialog.getByRole("switch");
	await expect(switches).toHaveCount(4);
	await expect(switches.nth(2)).toHaveAccessibleName("Side by side");
	await expect(switches.nth(3)).toHaveAccessibleName(
		"Enable Advanced Features",
	);
	// No Chapters switch: chapters are always on.
	await expect(dialog.getByRole("switch", { name: "Chapters" })).toHaveCount(0);
	expect((await switches.nth(3).boundingBox())?.height).toBeGreaterThanOrEqual(
		40,
	);
	const whitespace = dialog.getByRole("switch", { name: "Ignore whitespace" });
	const side = dialog.getByRole("switch", { name: "Side by side" });
	await expect(side).toHaveAttribute("aria-checked", "false");
	const w = await whitespace.boundingBox();
	const b = await side.boundingBox();
	expect(b?.y).toBeGreaterThanOrEqual((w?.y ?? 0) + (w?.height ?? 0) - 1);
	expect(b?.height).toBeGreaterThanOrEqual(40);
	await side.click();
	await expect(side).toHaveAttribute("aria-checked", "true");
	await expect(whitespace).toHaveAttribute("aria-checked", "false");
	await page.reload();
	await gear.click();
	await expect(side).toHaveAttribute("aria-checked", "true");
	await expect(whitespace).toHaveAttribute("aria-checked", "false");
	await side.click();
	await expect(side).toHaveAttribute("aria-checked", "false");
});

test("The Enable Advanced Features tooltip shows above the Settings popover or sheet", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr();
	const s = await startCrb();
	await page.goto(reviewPage(s.url, "files"));
	await page
		.getByTestId("app-header-row")
		.getByRole("button", { name: "Settings" })
		.click();
	const dialog = page.getByRole("dialog", { name: "Settings" });
	await dialog
		.getByRole("switch", { name: "Enable Advanced Features" })
		.focus();
	const tip = page.getByRole("tooltip", {
		name: "This enables features you usually won't use, and clutter the UX, but instead delegate to your AI, e.g. splitting clusters manually",
	});
	await expect(tip).toBeVisible();
	// The top layer would paint a body-level tooltip under the dialog.
	const onTop = await tip.evaluate((el) => {
		// The tip ignores the pointer, so a hit test would skip it.
		(el as HTMLElement).style.pointerEvents = "auto";
		const r = el.getBoundingClientRect();
		return el.contains(
			document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
		);
	});
	expect(onTop).toBe(true);
});

test("Global settings: each section's heading bar has its label between two hidden flourishes", async ({
	page,
	pr,
	startCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr();
	const s = await startCrb();
	const u = new URL(s.url);
	u.pathname = "/settings";
	await page.goto(u.href);
	const headings = page.getByRole("heading", { level: 2 });
	await expect(headings.first()).toBeVisible();
	expect(await headings.count()).toBeGreaterThanOrEqual(2);
	for (const heading of await headings.all()) {
		const flourishes = heading.getByTestId("flourish");
		await expect(flourishes).toHaveCount(2);
		for (const f of await flourishes.all()) {
			await expect(f).toBeVisible();
			await expect(f).toHaveAttribute("aria-hidden", "true");
		}
		// The name is the label alone, on one line.
		const label = (await heading.textContent()) ?? "";
		await expect(heading).toHaveAccessibleName(label);
		const text = heading.getByText(label, { exact: true });
		expect(await text.evaluate((el) => el.getClientRects().length)).toBe(1);
	}
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
});

test.describe("Overview prompts (CAR-604)", () => {
	// Its own crb serve: Settings writes the server's config.json.
	test.use({ crbServer: "own" });

	const prompts = (page: Page) =>
		page.evaluate(async () => {
			const res = await fetch("/api/overview-settings", { cache: "no-store" });
			return (await res.json()) as {
				analysisPrompt: string;
				prepPrompt: string;
				own: { analysisPrompt: boolean; prepPrompt: boolean };
			};
		});

	test("the two prompts save on leaving the box, survive a reload, reset, and fit the phone", async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		await pr();
		const s = await startCrb();
		const u = new URL(s.url);
		u.pathname = "/settings";
		await page.goto(u.href);
		const section = page.getByTestId("settings-overview");
		await expect(
			section.getByRole("heading", { level: 2, name: "Overview" }),
		).toBeVisible();
		const analysis = section.getByRole("textbox", { name: "Triage prompt" });
		const prep = section.getByRole("textbox", { name: "Preparation prompt" });
		const resetPrep = section.getByRole("button", {
			name: "Reset Preparation prompt to default",
		});
		await expect(analysis).toHaveValue(/triage_guide/);
		await expect(prep).toHaveValue(/prepare_guide/);
		await expect(resetPrep).toBeDisabled();

		await prep.fill("\n/deep-review-prep");
		await analysis.focus();
		await expect(resetPrep).toBeEnabled();
		await expect(prep).toHaveValue("/deep-review-prep");
		expect(await prompts(page)).toMatchObject({
			prepPrompt: "/deep-review-prep",
			own: { analysisPrompt: false, prepPrompt: true },
		});
		await page.reload();
		await expect(prep).toHaveValue("/deep-review-prep");
		await expect(analysis).toHaveValue(/triage_guide/);

		// Layout: no sideways scroll, tap targets of 40px.
		await expectNoPageOverflow(page);
		for (const el of [analysis, prep, resetPrep]) {
			expect((await el.boundingBox())?.height).toBeGreaterThanOrEqual(40);
		}

		// Reset asks first and then offers Undo; nothing around it moves
		// (the title and the box keep their place, whichever button shows).
		// Page coordinates: pressing a button may scroll the page.
		const place = (el: Locator) =>
			el.evaluate((node) => {
				const r = node.getBoundingClientRect();
				return {
					x: r.x + window.scrollX,
					y: r.y + window.scrollY,
					width: r.width,
				};
			});
		const geometry = async () => ({
			title: await place(
				section.getByRole("heading", { name: "Preparation prompt" }),
			),
			box: await place(prep),
		});
		const before = await geometry();
		await resetPrep.click();
		const sure = section.getByRole("button", {
			name: "Reset Preparation prompt to default?",
		});
		await expect(sure).toBeVisible();
		expect(await geometry()).toEqual(before);
		expect(await prompts(page)).toMatchObject({
			prepPrompt: "/deep-review-prep",
		});
		await sure.click();
		await expect(prep).toHaveValue(/prepare_guide/);
		const undo = section.getByRole("button", {
			name: "Undo: Reset Preparation prompt",
		});
		await expect(undo).toBeVisible();
		expect((await undo.boundingBox())?.height).toBeGreaterThanOrEqual(40);
		expect(await geometry()).toEqual(before);
		await expectNoPageOverflow(page);
		await expect
			.poll(async () => (await prompts(page)).own.prepPrompt)
			.toBe(false);
		await undo.click();
		await expect(prep).toHaveValue("/deep-review-prep");
		await expect(resetPrep).toBeEnabled();
		expect(await prompts(page)).toMatchObject({
			prepPrompt: "/deep-review-prep",
			own: { analysisPrompt: false, prepPrompt: true },
		});
	});

	test("a prompt over 8,000 characters is refused where it is typed", async ({
		page,
		pr,
		startCrb,
		isMobile,
	}) => {
		if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
		await pr();
		const s = await startCrb();
		const u = new URL(s.url);
		u.pathname = "/settings";
		await page.goto(u.href);
		const section = page.getByTestId("settings-overview");
		const analysis = section.getByRole("textbox", { name: "Triage prompt" });
		await analysis.fill("x".repeat(8001));
		await section.getByRole("textbox", { name: "Preparation prompt" }).focus();
		await expect(section.getByTestId("overview-analysis-note")).toContainText(
			"8000",
		);
		expect((await prompts(page)).own.analysisPrompt).toBe(false);
	});
});
