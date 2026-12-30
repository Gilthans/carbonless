import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import {
	type FakeArtifacts,
	release,
	type Scenario,
} from "../test/fake-gh/scenario";
import {
	expectNoPageOverflow,
	openFiles,
	tapHeight,
	tapWidth,
} from "./files-ui";
import { expect, expectLoadingThen, type Pr, test } from "./fixtures";
import { png } from "./images";

/*
 * A review artifact's sync with the PR's GitHub artifacts (CAR-613; step 2
 * of the two-way sync CAR-560, docs/superpowers/specs/2026-12-04-review-
 * artifacts-design.md, "GitHub artifacts (push)"): a toggle in the file's
 * header, off by default; turning it on asks first, then pushes the file
 * and every new version of it. An import from GitHub is on and locked.
 */

const FOLDER = "Review Artifacts";
const NOTES = "notes.md";

/** `/api/r/<id>/<path>` of the review at `url`, with its key. */
function api(url: string, path: string): string {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	return `${u.origin}/api/r/${id}/${path}${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** Attaches `content` at `path` on the head, as the upload dialog does. */
async function attach(url: string, path: string, content: string | Uint8Array) {
	const form = new FormData();
	form.set("side", "head");
	form.set("path", path);
	form.set("file", new Blob([content as BlobPart]), path.split("/").at(-1));
	const res = await fetch(api(url, "artifacts"), {
		method: "POST",
		body: form,
	});
	if (!res.ok) {
		throw new Error(`attach answered ${res.status}: ${await res.text()}`);
	}
}

const rowOf = (page: Page, path: string) =>
	page.getByRole("region", { name: `${FOLDER}/${path}` });
const toggleOf = (page: Page, path: string) =>
	rowOf(page, path).getByTestId("artifact-sync");

/** GitHub's artifacts on the PR, as the fake holds them now. */
const onGithub = (p: Pr): FakeArtifacts["items"] =>
	(JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario).prs[
		String(p.number)
	]?.artifacts?.items ?? [];
const bodies = (p: Pr, name: string) =>
	onGithub(p)
		.find((a) => a.name === name)
		?.versions.map((v) => v.body) ?? [];
const setGithub = (p: Pr, artifacts: FakeArtifacts) =>
	p.editScenario((s) => {
		const entry = s.prs[String(p.number)];
		if (!entry) throw new Error("no PR");
		entry.artifacts = artifacts;
	});

/** Turns the sync on through its confirm. */
async function turnOn(page: Page, toggle: Locator) {
	await toggle.click();
	const confirm = page.getByTestId("artifact-sync-confirm");
	await expect(confirm).toBeVisible();
	await confirm.getByTestId("artifact-sync-yes").click();
	await expect(confirm).toHaveCount(0);
}

test("off by default and grey; on after its confirm, the file is on the PR's GitHub artifacts, and a new version follows", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	const s = await startCrb();
	await attach(s.url, NOTES, "# Notes\n\none\n");
	await openFiles(page, s.url);
	const toggle = toggleOf(page, NOTES);
	await expect(toggle).toHaveAttribute("data-state", "off");
	await expect(toggle).toHaveAttribute("aria-label", "Sync to GitHub: off");
	await expect(toggle).toHaveAttribute("aria-pressed", "false");
	await expect(toggle).toHaveClass(/text-faint/);
	// Principle 5: a finger-sized target on touch.
	if (test.info().project.name === "phone") {
		expect(await tapHeight(toggle)).toBeGreaterThanOrEqual(40);
		// 40px wide too, yet never over a neighbour: a tap at the centre of
		// anything else in the file's header (an icon, the counts, a
		// button) hits that, not the toggle (which turns off with no
		// confirm).
		expect(await tapWidth(toggle)).toBeGreaterThanOrEqual(40);
		const header = rowOf(page, NOTES).locator("header").first();
		const strays = await header.evaluate((box) => {
			const sync = box.querySelector("[data-testid=artifact-sync]");
			const others = [
				...box.querySelectorAll(
					"button, a, [role=img], svg, [data-testid] > span, .tabular-nums",
				),
			].filter((el) => !sync?.contains(el) && !el.contains(sync));
			return others.flatMap((el) => {
				const r = el.getBoundingClientRect();
				if (r.width === 0 || r.height === 0) return [];
				const hit = document.elementFromPoint(
					r.left + r.width / 2,
					r.top + r.height / 2,
				);
				return sync?.contains(hit) ? [el.outerHTML.slice(0, 80)] : [];
			});
		});
		expect(strays).toEqual([]);
	}
	// The confirm says who will see it, and nothing is sent before it.
	await toggle.click();
	const confirm = page.getByTestId("artifact-sync-confirm");
	await expect(confirm).toContainText(
		"Everyone who can see the PR will see this file.",
	);
	await expectNoPageOverflow(page);
	expect(p.ghLog()).not.toMatch(/-X PUT/);
	await confirm.getByTestId("artifact-sync-yes").click();
	await expect(toggle).toHaveAttribute("data-state", "on");
	await expect(toggle).toHaveAttribute(
		"aria-label",
		'Synced to GitHub as "notes.md"',
	);
	await expect(toggle).toHaveClass(/text-accent/);
	expect(onGithub(p)).toEqual([
		expect.objectContaining({ creator: "Octo_Cat", name: "notes.md" }),
	]);
	expect(bodies(p, "notes.md")).toEqual(["# Notes\n\none\n"]);
	// A new version goes up on its own, no click.
	await attach(s.url, NOTES, "# Notes\n\ntwo\n");
	await expect
		.poll(() => bodies(p, "notes.md"))
		.toEqual(["# Notes\n\none\n", "# Notes\n\ntwo\n"]);
	// Off: no confirm, nothing more pushed.
	await toggle.click();
	await expect(page.getByTestId("artifact-sync-confirm")).toHaveCount(0);
	await expect(toggle).toHaveAttribute("data-state", "off");
	expect(bodies(p, "notes.md")).toHaveLength(2);
});

test("pushing: the spinner in the toggle's own box while GitHub's answer is held, nothing moves; then on", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({ scenario: { hold: ["artifact-push"] } });
	const s = await startCrb();
	await attach(s.url, NOTES, "# Notes\n");
	await openFiles(page, s.url);
	const toggle = toggleOf(page, NOTES);
	await expect(toggle).toHaveAttribute("data-state", "off");
	const header = rowOf(page, NOTES).getByTestId("artifact-icons");
	const box = async () => ({
		toggle: await toggle.boundingBox(),
		icons: await header.boundingBox(),
	});
	const before = await box();
	await turnOn(page, toggle);
	await expectLoadingThen({
		loading: toggle.and(
			page.locator('[data-state="pushing"][aria-busy="true"]'),
		),
		// Never "in sync" while GitHub hasn't answered.
		empty: [toggle.and(page.locator('[data-state="on"]'))],
		release: async () => {
			await expect(toggle.locator("[data-spinner]")).toBeVisible();
			// The spinner is in the icon's place: nothing moved.
			expect(await box()).toEqual(before);
			release(p.scenarioPath, "artifact-push");
		},
		result: toggle.and(page.locator('[data-state="on"]')),
	});
	expect(await box()).toEqual(before);
});

test("no write access (404): the toggle stays on with a quiet alert saying why; no toast, no error on the page", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	setGithub(p, { writeDenied: true, items: [] });
	const s = await startCrb();
	await attach(s.url, NOTES, "# Notes\n");
	await openFiles(page, s.url);
	const toggle = toggleOf(page, NOTES);
	await turnOn(page, toggle);
	await expect(toggle).toHaveAttribute("data-state", "failed");
	await expect(toggle).toHaveAttribute(
		"aria-label",
		"Sync to GitHub failed: No write access to the PR's artifacts",
	);
	await expect(toggle).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByRole("alert")).toHaveCount(0);
	// Not tried again in a loop: one write.
	expect(p.ghLog().match(/-X PUT/g)).toHaveLength(1);
	// The file and its review are as they were.
	await expect(rowOf(page, NOTES)).toBeVisible();
});

test("an artifact imported from GitHub has its toggle on and locked", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	setGithub(p, {
		items: [
			{
				number: 1,
				creator: "perf-bot",
				name: "Perf Report",
				type: "generic",
				versions: [
					{
						commit_oid: null,
						body: "# Perf\n",
						actor: "perf-bot",
						created_at: "2026-12-15T10:00:00Z",
					},
				],
			},
		],
	});
	const s = await startCrb();
	await openFiles(page, s.url);
	const toggle = toggleOf(page, "github/perf-bot/Perf Report.md");
	await expect(toggle).toHaveAttribute("data-state", "locked");
	await expect(toggle).toHaveAttribute(
		"aria-label",
		"From GitHub: always synced",
	);
	await expect(toggle).toHaveAttribute("aria-pressed", "true");
	await expect(toggle).toHaveAttribute("aria-disabled", "true");
	// Disabled (aria-disabled): a click past Playwright's own wait does nothing.
	await toggle.click({ force: true });
	await expect(page.getByTestId("artifact-sync-confirm")).toHaveCount(0);
	expect(p.ghLog()).not.toMatch(/-X PUT/);
});

test("the confirm by keyboard: Escape cancels with nothing sent, Enter on Sync turns it on", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	const s = await startCrb();
	await attach(s.url, NOTES, "# Notes\n");
	await openFiles(page, s.url);
	const toggle = toggleOf(page, NOTES);
	await toggle.focus();
	await page.keyboard.press("Enter");
	const confirm = page.getByTestId("artifact-sync-confirm");
	await expect(confirm).toBeVisible();
	// Cancel has the focus: the safe answer is the default.
	await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(confirm).toHaveCount(0);
	await expect(toggle).toHaveAttribute("data-state", "off");
	expect(p.ghLog()).not.toMatch(/-X PUT/);
	await toggle.focus();
	await page.keyboard.press("Enter");
	await expect(confirm).toBeVisible();
	await page.keyboard.press("Tab");
	await expect(confirm.getByTestId("artifact-sync-yes")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(toggle).toHaveAttribute("data-state", "on");
	expect(bodies(p, "notes.md")).toEqual(["# Notes\n"]);
});

test("a file that can't sync says why, disabled", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr();
	const s = await startCrb();
	await attach(s.url, "data.json", "{}\n");
	await openFiles(page, s.url);
	const toggle = toggleOf(page, "data.json");
	await expect(toggle).toHaveAttribute("data-state", "unsupported");
	await expect(toggle).toHaveAttribute(
		"aria-label",
		"Can't sync: Only Markdown and images sync to GitHub",
	);
	// Disabled (aria-disabled): a click past Playwright's own wait does nothing.
	await toggle.click({ force: true });
	await expect(page.getByTestId("artifact-sync-confirm")).toHaveCount(0);
	expect(p.ghLog()).not.toMatch(/-X PUT/);
});

test("a screenshot syncs: the confirm says an upload can't be deleted, the spinner while it uploads, then on GitHub as that one image (CAR-623)", async ({
	page,
	pr,
	startCrb,
}) => {
	const p = await pr({ scenario: { hold: ["asset-upload"] } });
	const s = await startCrb();
	const shot = png(40, 30, [200, 0, 0, 255]);
	await attach(s.url, "shot.png", shot);
	await openFiles(page, s.url);
	const toggle = toggleOf(page, "shot.png");
	await expect(toggle).toHaveAttribute("data-state", "off");
	await toggle.click();
	const confirm = page.getByTestId("artifact-sync-confirm");
	await expect(confirm).toContainText(
		"Everyone who can see the PR will see this file. An uploaded image can't be deleted.",
	);
	await expectNoPageOverflow(page);
	if (test.info().project.name === "phone") {
		const yes = confirm.getByTestId("artifact-sync-yes");
		expect(await tapHeight(yes)).toBeGreaterThanOrEqual(40);
	}
	// Nothing leaves before the yes: an upload can't be undone.
	expect(p.ghLog()).not.toMatch(/^api https:\/\/uploads\.github\.com\//m);
	await confirm.getByTestId("artifact-sync-yes").click();
	await expectLoadingThen({
		loading: toggle.and(
			page.locator('[data-state="pushing"][aria-busy="true"]'),
		),
		empty: [toggle.and(page.locator('[data-state="on"]'))],
		release: async () => release(p.scenarioPath, "asset-upload"),
		result: toggle.and(page.locator('[data-state="on"]')),
	});
	await expect(toggle).toHaveAttribute(
		"aria-label",
		'Synced to GitHub as "shot.png"',
	);
	const scenario = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	const [upload] = scenario.uploads ?? [];
	expect(scenario.assets?.[upload?.id ?? ""]).toBe(
		Buffer.from(shot).toString("base64"),
	);
	expect(bodies(p, "shot.png")).toEqual([
		`![shot.png](https://github.com/user-attachments/assets/${upload?.id})`,
	]);
	// Its own push never comes back as a second file.
	await expect(rowOf(page, "github/Octo_Cat/shot.png")).toHaveCount(0);
});
