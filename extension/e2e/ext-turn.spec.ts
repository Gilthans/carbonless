/// <reference types="chrome" />
/**
 * The toolbar badge's turn count (CAR-413), in real Chrome with the test
 * build, a real `crb serve` and the fake gh: the total on the badge and in
 * the title, Home's poke lowering it at once, a new review request raising
 * it on a poll (and the icon's bloom), crb stopping, and a count still
 * loading. The worker's poll runs when a test says so
 * (`__crbTestTurnTick`, resolving once the badge is set), never on the
 * minute alarm's clock.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "@playwright/test";
import type { Crb, Pr } from "../../e2e/fixtures";
import { homePr, release } from "../../test/fake-gh/scenario";
import { type Ext, expect, test } from "./fixtures";

declare global {
	var __crbTestTurnTick: (() => Promise<void>) | undefined;
	var __crbDrawn: number[][] | undefined;
}

// Its own crb serve: Home keeps config and caches, and a test stops crb.
test.use({ crbServer: "own" });

const VIEWER = "Octo";
const now = Date.now();
const iso = (minutesAgo: number) =>
	new Date(now - minutesAgo * 60_000).toISOString();

/** The test hooks' token, for the crb serve these tests start (testHooks.ts). */
const HOOKS = "0123456789abcdef0123456789abcdef";
test.beforeEach(() => {
	process.env.CRB_TEST_HOOKS = HOOKS;
});
test.afterEach(() => {
	delete process.env.CRB_TEST_HOOKS;
});

// The fake avatars' host doesn't resolve (and the harness blocks the
// network): serve each a plain disc.
test.beforeEach(async ({ context }) => {
	await context.route("https://avatars.example/**", (route) =>
		route.fulfill({
			contentType: "image/svg+xml",
			body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1" fill="#5f6a8a"/></svg>',
		}),
	);
});

/** Makes Home's data `ms` older, so the next count read starts a refresh. */
async function ageHome(origin: string, ms: number): Promise<void> {
	const res = await fetch(`${origin}/api/_test/home-age`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-crb-test-hook": HOOKS,
		},
		body: JSON.stringify({ ms }),
	});
	expect(res.status).toBe(200);
}

/** A PR whose review is asked of the viewer. */
const requested = (number: number, title: string, author = "alice") =>
	homePr({
		repo: "acme/api",
		number,
		title,
		author,
		requested: [VIEWER],
		requestEvents: [{ who: VIEWER, by: author, at: iso(30) }],
		updatedAt: iso(30),
	});

/**
 * One of the viewer's own PRs waiting on them (changes requested) and two
 * review requests: 1 of yours, 2 to review.
 */
const turnPrs = () => [
	homePr({
		repo: "acme/api",
		number: 1,
		title: "Snooze PRs from the inbox",
		author: VIEWER,
		requestEvents: [{ who: "bob", by: VIEWER, at: iso(180) }],
		reviews: [{ login: "bob", state: "CHANGES_REQUESTED", at: iso(120) }],
		updatedAt: iso(120),
	}),
	requested(2, "Retry flaky uploads"),
	requested(3, "Rate-limit gh polling", "carol"),
];

const THREE = {
	text: "3",
	title: "Your turn: 1 of yours, 2 to review",
};

/** A crb with the turn PRs, the extension connected to it. */
async function connected(
	workdir: string,
	pr: (opts?: object) => Promise<Pr>,
	startCrb: () => Promise<Crb>,
	ext: Ext,
	{ hold = false } = {},
) {
	const made = await pr({
		scenario: {
			user: { login: VIEWER, avatarUrl: `https://avatars.example/${VIEWER}` },
			viewerRepos: [{ name: "acme/api", relation: "ORGANIZATION_MEMBER" }],
		},
	});
	made.editScenario((s) => {
		s.repos = { "acme/api": { prs: turnPrs() } };
		if (hold) s.hold = ["home:acme/api"];
	});
	// Home's view: the repos the count reads (crb's config, read at start).
	const config = join(workdir, "config", "carbonless");
	mkdirSync(config, { recursive: true });
	writeFileSync(
		join(config, "config.json"),
		JSON.stringify({ views: [{ name: "My PRs", repos: ["acme/api"] }] }),
	);
	const crb = await startCrb();
	const origin = new URL(crb.url).origin;
	// A keyless crb (loopback).
	await ext.connectTo(origin, null);
	return { made, crb, origin };
}

/** One poll of the worker, resolving once the badge is set. */
const tick = (ext: Ext) =>
	ext.run(async () => {
		const t = globalThis.__crbTestTurnTick;
		if (!t) throw new Error("not the test build");
		await t();
	}, null);

/** The badge text and the hover title, as the worker set them. */
const shown = (ext: Ext) =>
	ext.run(
		async () => ({
			text: await chrome.action.getBadgeText({}),
			title: await chrome.action.getTitle({}),
		}),
		null,
	);

/** Polls (a tick each) until the badge and title are `want`. */
const expectShown = (ext: Ext, want: { text: string; title: string }) =>
	expect
		.poll(async () => {
			await tick(ext);
			return shown(ext);
		})
		.toEqual(want);

/** A row's hover action on Home (the ⋯ sheet on a touch screen). */
async function rowAction(page: Page, row: Locator, name: string) {
	const more = row.getByRole("button", { name: /^Actions for #/ });
	if (await more.isVisible()) {
		await more.click();
		await page.getByRole("dialog").getByRole("button", { name }).click();
		return page.getByRole("dialog");
	}
	await row.hover();
	await row.getByRole("button", { name, exact: true }).click();
	return page.getByRole("dialog", { name });
}

test("badge shows the total, and the title splits it", async ({
	workdir,
	pr,
	startCrb,
	ext,
}) => {
	await connected(workdir, pr, startCrb, ext);
	await expectShown(ext, THREE);
});

test("snoozing on Home lowers it at once, no poll called", async ({
	page,
	workdir,
	pr,
	startCrb,
	ext,
}) => {
	const { origin } = await connected(workdir, pr, startCrb, ext);
	await expectShown(ext, THREE);

	await page.goto(`${origin}/`);
	const turn = page.getByRole("region", { name: /^Your turn/ });
	const row = turn
		.getByTestId(/^home-row/)
		.filter({ hasText: "Retry flaky uploads" });
	await expect(row).toBeVisible();
	const dialog = await rowAction(page, row, "Snooze");
	await dialog.getByRole("button", { name: /Tomorrow/ }).click();
	await expect(turn.getByTestId("home-row")).toHaveCount(2);

	// No installClock: the poke crosses the real extension bridge, so the wait
	// is on the badge state with an expect (~1 s of debounce, 10 s expect).
	// Home's poke (a second after its set of rows changed) makes the worker
	// fetch: no tick here.
	await expect
		.poll(() => shown(ext))
		.toEqual({ text: "2", title: "Your turn: 1 of yours, 1 to review" });
});

test("a new review request raises it on the next poll, and the icon blooms", async ({
	workdir,
	pr,
	startCrb,
	ext,
}) => {
	const { made, origin } = await connected(workdir, pr, startCrb, ext);
	await expectShown(ext, THREE);

	// What the worker draws on the toolbar icon from here, frame by frame.
	await ext.run(() => {
		const drawn: number[][] = [];
		globalThis.__crbDrawn = drawn;
		const set = chrome.action.setIcon.bind(chrome.action) as (details: {
			imageData?: Record<string, ImageData>;
		}) => Promise<void>;
		(chrome.action as { setIcon: unknown }).setIcon = (details: {
			imageData?: Record<string, ImageData>;
		}) => {
			const d = details.imageData?.["32"];
			if (d) drawn.push(Array.from(d.data));
			return set(details);
		};
	}, null);

	made.editScenario((s) => {
		s.repos?.["acme/api"]?.prs.push(requested(4, "Migrate alerts table"));
	});
	// Home's data is older than the extension's refresh period: the next
	// read starts Home's own refresh in the background, the one after sees it.
	await ageHome(origin, 600_000);
	await expectShown(ext, {
		text: "4",
		title: "Your turn: 1 of yours, 3 to review",
	});

	// The rise played the bloom: several different frames on the icon.
	const frames = await ext.run(() => globalThis.__crbDrawn ?? [], null);
	expect(new Set(frames.map((f) => f.join(","))).size).toBeGreaterThan(3);

	// For a look at the real drawing (CRB_ICON_SHOTS=<dir>): the first
	// frame, a middle one and the last, enlarged.
	const dir = process.env.CRB_ICON_SHOTS;
	if (dir) {
		mkdirSync(dir, { recursive: true });
		const pick = [0, Math.floor(frames.length / 2), frames.length - 1];
		writeFileSync(
			join(dir, "icon-bloom.png"),
			await enlarged(pick.map((i) => frames[i] ?? [])),
		);
	}
});

/** 32 px RGBA frames side by side on a toolbar-grey strip, 8x, as a PNG. */
async function enlarged(frames: number[][]): Promise<Buffer> {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		const data = await page.evaluate((all) => {
			const scale = 8;
			const gap = 16;
			const canvas = document.createElement("canvas");
			canvas.width = all.length * (32 * scale + gap) + gap;
			canvas.height = 32 * scale + 2 * gap;
			const ctx = canvas.getContext("2d");
			if (!ctx) throw new Error("no 2d context");
			ctx.fillStyle = "#dee1e6";
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			ctx.imageSmoothingEnabled = false;
			all.forEach((px, n) => {
				const cell = document.createElement("canvas");
				cell.width = cell.height = 32;
				cell
					.getContext("2d")
					?.putImageData(
						new ImageData(new Uint8ClampedArray(px), 32, 32),
						0,
						0,
					);
				ctx.drawImage(
					cell,
					gap + n * (32 * scale + gap),
					gap,
					32 * scale,
					32 * scale,
				);
			});
			return canvas.toDataURL("image/png").split(",")[1] ?? "";
		}, frames);
		return Buffer.from(data, "base64");
	} finally {
		await browser.close();
	}
}

test("stopping crb hides the badge and says unreachable", async ({
	workdir,
	pr,
	startCrb,
	ext,
}) => {
	const { crb } = await connected(workdir, pr, startCrb, ext);
	await expectShown(ext, THREE);
	await crb.stop();
	await expectShown(ext, { text: "", title: "crb isn't reachable" });
});

test("held gh: no badge and a loading title, then the count", async ({
	workdir,
	pr,
	startCrb,
	ext,
}) => {
	const { made } = await connected(workdir, pr, startCrb, ext, { hold: true });
	// While gh holds Home's list the count is asked (and pending) more than
	// once: never a 0 or "nothing waiting" for an answer that hasn't come.
	for (let i = 0; i < 2; i++) {
		await tick(ext);
		expect(await shown(ext)).toEqual({
			text: "",
			title: "Open in crb · loading your turn…",
		});
	}
	release(made.scenarioPath, "home:acme/api");
	await expectShown(ext, THREE);
});
