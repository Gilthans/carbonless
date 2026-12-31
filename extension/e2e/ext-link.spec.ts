/// <reference types="chrome" />
/**
 * The link (CAR-370): the icon lights up on GitHub PR pages (Chrome's
 * declarativeContent rule) and a click opens crb: the PR from a PR page,
 * crb's Home elsewhere, the setup page when no crb is connected. The
 * GitHub pages are routed stand-ins: nothing reaches the network.
 */
import { PR_ORIGIN_AND_PATH } from "../src/pr";
import {
	EXTENSION_ORIGIN,
	type Ext,
	expect,
	PROBE_LIT,
	PROBE_SEEN,
	test,
} from "./fixtures";

const PR_TITLE = "Add widget cache";

/** A GitHub page stand-in for every github.com URL the test opens. */
test.beforeEach(async ({ context }) => {
	await context.route(/^https:\/\/github\.com\//, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: "<!doctype html><title>GitHub stand-in</title><p>GitHub</p>",
		}),
	);
});

/** The declarativeContent rules the worker holds. */
const rules = (ext: Ext) =>
	ext.run(
		() =>
			new Promise<chrome.events.Rule[]>((done) =>
				chrome.declarativeContent.onPageChanged.getRules(done),
			),
		null,
	);

test("the PR rule: registered once, on github.com PR pages, with the lit icon", async ({
	ext,
}) => {
	await expect.poll(async () => (await rules(ext)).length).toBe(1);
	const [rule] = await rules(ext);
	expect(rule?.id).toBe("crb-pr-page");
	expect(rule?.conditions).toEqual([
		{
			instanceType: "declarativeContent.PageStateMatcher",
			pageUrl: {
				hostEquals: "github.com",
				schemes: ["https"],
				originAndPathMatches: PR_ORIGIN_AND_PATH,
			},
		},
	]);
	const action = rule?.actions[0] as {
		instanceType: string;
		imageData: Record<string, unknown>;
	};
	expect(rule?.actions).toHaveLength(1);
	expect(action.instanceType).toBe("declarativeContent.SetIcon");
	// The lit icon, drawn at both toolbar sizes.
	expect(Object.keys(action.imageData).sort()).toEqual(["16", "32"]);
});

/** `crbProbeLit` → `data-crb-probe-lit`. */
const attr = (key: string) =>
	`data-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

test.describe("Chrome's own matching (RF3)", () => {
	test.use({ extensionBuild: "rf3-probe" });

	test("lights PR pages and their variants, not the PR list, a new PR or a malformed number", async ({
		context,
		ext,
	}) => {
		await expect.poll(async () => (await rules(ext)).length).toBe(1);
		// The registered rule's conditions as Chrome holds them (read back)
		// go on a probe rule whose action Chrome runs in the page: a script
		// that marks it lit. A second rule marks every github.com page seen,
		// so a page left unlit is one Chrome evaluated and didn't match.
		await ext.run(async () => {
			const events = chrome.declarativeContent.onPageChanged;
			const [rule] = await new Promise<chrome.events.Rule[]>((done) =>
				events.getRules(["crb-pr-page"], done),
			);
			if (!rule) throw new Error("no PR rule");
			const matcher = (pageUrl: chrome.events.UrlFilter) =>
				new chrome.declarativeContent.PageStateMatcher({ pageUrl });
			const script = (js: string) =>
				new chrome.declarativeContent.RequestContentScript({ js: [js] });
			await new Promise<void>((done, fail) =>
				events.addRules(
					[
						{
							id: "probe-lit",
							conditions: rule.conditions.map((c) =>
								matcher((c as { pageUrl: chrome.events.UrlFilter }).pageUrl),
							),
							actions: [script("probe-lit.js")],
						},
						{
							id: "probe-seen",
							conditions: [matcher({ hostEquals: "github.com" })],
							actions: [script("probe-seen.js")],
						},
					],
					() => {
						const error = chrome.runtime.lastError;
						if (error) fail(new Error(error.message));
						else done();
					},
				),
			);
		}, null);

		// Chrome loads a rule's script files into a renderer after addRules
		// answers, and a page that loads before then runs neither: each URL
		// loads in one tab until its mark is there (CI's runner needed more
		// than one load where the devbox didn't). Each try starts from
		// about:blank, so it is a new document even when only the hash
		// differs from the last URL (a same-document jump runs no rules,
		// and would keep the last page's marks).
		//
		// The two rules' scripts come in no fixed order, and a load may get
		// one without the other: Chrome applies a load's matching rules in
		// its own order, so "seen" may run before "lit" (CI: seen, not yet
		// lit, on /pull/12/), and a load can run "lit" and never "seen"
		// (CI: lit, no seen for 10 s, on /pull/12/). So a page that should
		// light loads until one load has both marks; a page that shouldn't
		// waits for "seen" (Chrome evaluated this load), then lets the
		// page's queue run (a later "lit" would land there), then finds no
		// "lit".
		const tab = await context.newPage();
		const html = tab.locator("html");
		const load = async (url: string, marks: string[]) =>
			expect(
				async () => {
					await tab.goto("about:blank");
					await tab.goto(url);
					for (const mark of marks)
						await expect(html).toHaveAttribute(attr(mark), "1", {
							timeout: 1_000,
						});
					// Bounded: a URL whose loads never get the marks fails here,
					// naming it, rather than as the whole test's timeout.
				},
				`no ${marks.join(" + ")} on ${url}`,
			).toPass({ timeout: 20_000 });
		const expectLit = (url: string) => load(url, [PROBE_LIT, PROBE_SEEN]);
		const expectUnlit = async (url: string) => {
			await load(url, [PROBE_SEEN]);
			// Tasks already queued in the page run before these timers do.
			for (let i = 0; i < 5; i++)
				await tab.evaluate(() => new Promise((r) => setTimeout(r, 0)));
			expect(await html.getAttribute(attr(PROBE_LIT)), url).toBeNull();
		};
		// A PR page lit first: both scripts are in.
		await expectLit("https://github.com/warm/up/pull/1");
		for (const url of [
			"https://github.com/acme/widget/pull/12?w=1",
			"https://github.com/acme/widget/pull/12/files#diff-1",
			"https://github.com/acme/widget/pull/12/",
			"https://github.com/Acme/widget/pull/12",
		]) {
			await expectLit(url);
		}
		for (const url of [
			"https://github.com/acme/widget/pulls",
			"https://github.com/acme/widget/pull/new/x",
			"https://github.com/acme/widget/pull/12abc",
		]) {
			await expectUnlit(url);
		}
	});
});

test("a click on a PR page opens that PR in crb, which shows it", async ({
	page,
	pr,
	startCrb,
	ext,
}) => {
	const p = await pr();
	const s = await startCrb();
	const origin = new URL(s.url).origin;
	// The shared crb serve runs on loopback, keyless: no ?key= (RF1).
	await ext.connectTo(origin, null);
	const github = `https://github.com/${p.ownerRepo}/pull/${p.number}/files`;
	await page.goto(github);
	const opened = await ext.click(github);
	expect(opened.openedAt).toBe(`${origin}/pr/${p.ownerRepo}/${p.number}`);
	await expect(opened.page).toHaveURL(`${s.url}/overview`);
	await expect(opened.page.getByRole("heading", { level: 1 })).toHaveText(
		PR_TITLE,
	);
});

test("a click anywhere else opens crb's Home", async ({
	page,
	pr,
	startCrb,
	ext,
}) => {
	await pr();
	const origin = new URL((await startCrb()).url).origin;
	await ext.connectTo(origin, null);
	await page.goto("https://github.com/acme/widget/pulls");
	const fromList = await ext.click("https://github.com/acme/widget/pulls");
	expect(fromList.openedAt).toBe(`${origin}/`);
	// A tab whose URL the click doesn't get (chrome://, the new tab page).
	const fromBlank = await ext.click(undefined);
	expect(fromBlank.openedAt).toBe(`${origin}/`);
});

test.describe("with a keyed crb", () => {
	test.use({ crbServer: "own" });

	test("the click's link carries the key, which crb takes and drops from the address bar", async ({
		page,
		pr,
		startCrb,
		ext,
	}) => {
		const p = await pr();
		const s = await startCrb(undefined, ["--host", "0.0.0.0"]);
		const key = new URL(s.url).searchParams.get("key") ?? "";
		expect(key).not.toBe("");
		const origin = `http://127.0.0.1:${new URL(s.url).port}`;
		await ext.connectTo(origin, key);
		const github = `https://github.com/${p.ownerRepo}/pull/${p.number}`;
		await page.goto(github);
		const opened = await ext.click(github);
		expect(opened.openedAt).toBe(
			`${origin}/pr/${p.ownerRepo}/${p.number}?key=${encodeURIComponent(key)}`,
		);
		await expect(opened.page.getByRole("heading", { level: 1 })).toHaveText(
			PR_TITLE,
		);
		await expect(opened.page).toHaveURL(
			new RegExp(`^${origin}/r/[0-9a-z]{26}/overview$`),
		);
	});
});

test("not connected: a click opens the setup page, which connects from a pasted crb link on its confirm", async ({
	context,
	page,
	ext,
}) => {
	await page.goto("https://github.com/acme/widget/pull/3");
	const opened = await ext.click("https://github.com/acme/widget/pull/3");
	expect(opened.openedAt).toBe(`${EXTENSION_ORIGIN}/setup.html`);
	const setup = opened.page;
	await expect(setup.getByText("Open crb ▸ Settings ▸ Connect")).toBeVisible();
	// The link `crb <pr>` prints: origin and key, asked about before saving.
	await setup
		.getByRole("textbox", { name: "crb link" })
		.fill("http://box.example:4747/r/01hzzzzzzzzzzzzzzzzzzzzzzz?key=k%2By");
	await expect(setup.getByTestId("question")).toHaveText(
		"Connect to crb at http://box.example:4747",
	);
	expect((await ext.stored()).crb).toBeUndefined();
	await setup.getByRole("button", { name: "Connect" }).click();
	await expect(setup.getByTestId("done")).toBeVisible();
	expect((await ext.stored()).crb).toEqual({
		origin: "http://box.example:4747",
		key: "k+y",
	});
	// From now on the click goes there (a stand-in: no network).
	await context.route(/^http:\/\/box\.example:4747\//, (route) =>
		route.fulfill({ contentType: "text/html", body: "<p>crb stand-in</p>" }),
	);
	const next = await ext.click(undefined);
	expect(next.openedAt).toBe("http://box.example:4747/?key=k%2By");
});
