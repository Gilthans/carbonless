import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { prView, release } from "../test/fake-gh/scenario";
import { testGitEnv } from "../test/git-fixture";
import { askReviewByApi, chip, expect, reviewDrawer, test } from "./agent-ui";
import {
	expectNoPageOverflow,
	fileSection,
	progress,
	tapHeight,
} from "./files-ui";
import { installClock, type Pr, reviewPage } from "./fixtures";
import { callTool, join as joinSession } from "./mcp-tools";

/**
 * The agent links to code in any PR (CAR-267): links `ref` made, in an
 * answer a joined session gives over crb's MCP, open exactly the lines and
 * commit the agent read: this PR's here, another's in a new tab. Desktop
 * and phone. PR #7 (src/client.ts) is under review; #8 (src/token.ts) is
 * the PR below it.
 */

// Its own crb serve: the joined agent and its token.
test.use({ crbServer: "own" });

const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `const ${name}${i + 1} = ${i + 1};`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;
const edit = (ls: string[], at: Record<number, string>) =>
	text(ls.map((l, i) => at[i + 1] ?? l));

const CLIENT = "src/client.ts";
const TOKEN = "src/auth/token.ts";
const client = lines(40, "c");
const token = lines(60, "t");

const fixture = {
	base: { [CLIENT]: text(client), [TOKEN]: text(token) },
	files: [
		{
			message: "retry",
			files: { [CLIENT]: edit(client, { 20: "retry(1);", 21: "retry(2);" }) },
		},
	],
};
const LOWER: Record<number, string> = {
	40: "export async function refresh() {",
	41: "  return post();",
	42: "}",
};

const gitIn =
	(p: Pr) =>
	(...args: string[]) =>
		execFileSync("git", args, {
			cwd: p.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();

/** Commits `files` on `onto` as the head of PR `n` of the same repo; its SHA. */
function pushOther(
	p: Pr,
	n: number,
	onto: string,
	files: Record<string, string>,
): string {
	const git = gitIn(p);
	const work = join(p.repo.path, ".git", "other-pr");
	git("worktree", "add", "--quiet", "--detach", work, onto);
	let sha: string;
	try {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(work, path)), { recursive: true });
			writeFileSync(join(work, path), content);
		}
		git("-C", work, "add", "--all");
		git("-C", work, "commit", "--quiet", "-m", "other");
		sha = git("-C", work, "rev-parse", "HEAD");
	} finally {
		git("worktree", "remove", "--force", work);
	}
	git("update-ref", `refs/pull/${n}/head`, sha);
	p.editScenario((s) => {
		s.prs[n] = {
			view: prView({
				number: n,
				title: "Token refresh",
				url: `https://github.com/${p.ownerRepo}/pull/${n}`,
				headRefOid: sha,
				headRefName: "token",
				baseRefName: "main",
			}),
		};
	});
	return sha;
}

/** A joined session: `ask` puts the reviewer's question to it, `answer` answers it. */
async function agent(page: Page, url: string) {
	const { token: t, mcp } = await joinSession(page, url);
	let q: Record<string, unknown> | undefined;
	const u = new URL(url);
	/** Asked in the comparison `view`, as the page sends it. */
	const ask = async (view?: unknown) => {
		if (!view) await askReviewByApi(url, "Where does this come from?");
		else {
			const res = await page.request.post(
				`${u.origin}/api${u.pathname}/agent/threads${u.search}`,
				{
					data: {
						clientId: "e2e-since",
						text: "Where does this come from?",
						review: true,
						view,
					},
				},
			);
			expect(res.ok(), await res.text()).toBe(true);
		}
		q = await callTool(mcp, "next", { token: t });
	};
	return {
		ask,
		ref: async (args: Record<string, unknown>) =>
			String((await callTool(mcp, "ref", { token: t, ...args })).link),
		answer: async (answer: string) => {
			if (!q) await ask();
			await callTool(mcp, "reply", {
				token: t,
				thread: q?.thread,
				replyTo: q?.replyTo,
				text: answer,
			});
		},
	};
}

/** The review conversation's drawer, open, read anew. */
async function openAnswer(page: Page): Promise<Locator> {
	await page.reload();
	await chip(page).click();
	const answer = reviewDrawer(page).getByTestId("agent-message-ai");
	await expect(answer).toBeVisible();
	return answer;
}

const picked = (page: Page, path: string, side: "LEFT" | "RIGHT", n: number) =>
	fileSection(page, path).locator(`button[data-pick="${side}:${n}"]`);

/** The lines from `from` to `to` are the ones shown and highlighted. */
async function expectLanded(
	page: Page,
	path: string,
	side: "LEFT" | "RIGHT",
	from: number,
	to: number,
) {
	for (let n = from; n <= to; n++) {
		await expect(picked(page, path, side, n)).toHaveAttribute(
			"aria-pressed",
			"true",
		);
	}
	await expect(picked(page, path, side, from)).toBeInViewport();
	// Nothing past it (the next line may have no row).
	await expect(
		picked(page, path, side, to + 1).and(page.locator('[aria-pressed="true"]')),
	).toHaveCount(0);
}

const refresh = (l: Record<number, string> = LOWER) => ({
	[TOKEN]: edit(token, l),
});
const REFRESH = {
	pr: 8,
	path: TOKEN,
	startLine: 40,
	line: 42,
	expect: ["export async function refresh() {", "return post();", "}"],
};

test("a link to another PR's code opens a new tab on the lines and commit the agent read, after a newer push; the link fits a phone", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	test.slow();
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await installClock(page);
	const p = await pr(fixture);
	const read = pushOther(p, 8, p.mergeBase, refresh());
	const s = await agentCrb({ configured: false });
	await page.goto(s.url);
	const a = await agent(page, s.url);
	const link = await a.ref(REFRESH);
	expect(link).toContain(`/8/${read}/`);
	const words = link.replace(
		"[#8 ",
		"[the code that refreshes an expired token before every request, in #8 ",
	);
	await a.answer(`This PR only calls it. ${words} adds it.`);
	// Pushed after the answer: the lines move down.
	pushOther(p, 8, read, {
		[TOKEN]: `// one\n// two\n// three\n${edit(token, LOWER)}`,
	});

	const answer = await openAnswer(page);
	const shown = answer.getByTestId("agent-code-link");
	await expect(shown).toHaveAttribute("data-opens", "tab");
	await expect(shown).toHaveAccessibleDescription(/Opens in a new tab/);
	await expect(shown).toHaveAccessibleDescription(
		new RegExp(`${p.ownerRepo}#8.*${TOKEN}:40–42`),
	);
	// The last word and the icon are on one line, whatever the width.
	const [word, icon] = await shown.evaluate((el) => {
		const kept = el.querySelector(".whitespace-nowrap") as HTMLElement;
		const range = document.createRange();
		range.selectNodeContents(kept.firstChild as Node);
		const svg = kept.querySelector("svg") as SVGElement;
		return [range.getBoundingClientRect(), svg.getBoundingClientRect()].map(
			(r) => ({ top: r.top, bottom: r.bottom, right: r.right, left: r.left }),
		);
	});
	expect(icon?.left).toBeGreaterThanOrEqual((word?.right ?? 0) - 1);
	expect(icon?.top).toBeLessThan(word?.bottom ?? 0);
	expect(icon?.bottom).toBeGreaterThan(word?.top ?? 0);
	if (isMobile) {
		// It wraps, and each of its lines is a finger tall.
		const rects = await shown.evaluate((el) =>
			[...el.getClientRects()].map((r) => ({ h: r.height, right: r.right })),
		);
		expect(new Set(rects.map((r) => r.h)).size).toBeGreaterThan(0);
		expect(rects.length).toBeGreaterThan(1);
		for (const r of rects) expect(r.right).toBeLessThanOrEqual(360);
		expect(Math.max(...rects.map((r) => r.h))).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);

	const here = page.url();
	const popup = page.waitForEvent("popup");
	await shown.click();
	const tab = await popup;
	await expect(tab).toHaveURL(/\/r\/[0-9a-z]{26}\/files\?/);
	await expect(tab.getByRole("heading", { level: 1 })).toContainText(
		"Token refresh",
	);
	await expectLanded(tab, TOKEN, "RIGHT", 40, 42);
	// On the commit the agent read; the newer push is the head dot.
	expect(new URL(tab.url()).searchParams.get("head")).toBe(read);
	await expect(tab.getByTestId("ps-dot-head")).toBeVisible();
	await expect(tab.getByTestId("ps-upto")).toHaveCount(0);
	await expectNoPageOverflow(tab);
	// The review stays where it was, the answer with it.
	expect(page.url()).toBe(here);
	await expect(shown).toBeVisible();
});

test("a force-push that drops the commit doesn't move the link; removed lines open where they were", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	// Dropped before crb's clone ever had it: only GitHub has it, by its id.
	const unread = pushOther(p, 8, p.mergeBase, refresh({ 40: "early();" }));
	const read = pushOther(p, 8, p.mergeBase, refresh());
	p.editScenario((x) => {
		const other = x.prs[8];
		if (other) {
			other.graphql = {
				timelineItems: [
					{
						__typename: "HeadRefForcePushedEvent",
						createdAt: "2026-01-01T00:00:00Z",
						beforeCommit: { oid: unread },
						afterCommit: { oid: read },
					},
				],
			};
		}
	});
	const s = await agentCrb({ configured: false });
	await page.goto(s.url);
	const a = await agent(page, s.url);
	const added = await a.ref(REFRESH);
	const removed = await a.ref({
		pr: 8,
		path: TOKEN,
		side: "LEFT",
		line: 41,
		expect: ["const t41 = 41;"],
	});
	await a.answer(
		`${added} replaces ${removed}; at first [it](crb:code/${p.ownerRepo}/8/${unread}/${TOKEN}:40).`,
	);
	// Opened before the next push: its history still names that head.
	const early = async (tab: Page) => {
		await expectLanded(tab, TOKEN, "RIGHT", 40, 40);
		await expect(fileSection(tab, TOKEN)).toContainText("early();");
		await expect(tab.getByTestId("commit-notice")).toHaveCount(0);
	};
	const answered = (await openAnswer(page)).getByTestId("agent-code-link");
	const opened = page.waitForEvent("popup");
	await answered.nth(2).click();
	await early(await opened);
	pushOther(p, 8, p.mergeBase, { [TOKEN]: `// rewritten\n${text(token)}` });

	const links = (await openAnswer(page)).getByTestId("agent-code-link");
	await expect(links).toHaveCount(3);
	const open = async (i: number) => {
		const popup = page.waitForEvent("popup");
		await links.nth(i).click();
		return popup;
	};
	const first = await open(0);
	await expectLanded(first, TOKEN, "RIGHT", 40, 42);
	expect(new URL(first.url()).searchParams.get("head")).toBe(read);
	const second = await open(1);
	await expectLanded(second, TOKEN, "LEFT", 41, 41);
});

test("removed lines whose merge base moved open the file at its top, saying so", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	const first = pushOther(p, 8, p.mergeBase, {
		[CLIENT]: `// first\n${text(client)}`,
	});
	pushOther(p, 8, first, refresh());
	const s = await agentCrb({ configured: false });
	await page.goto(s.url);
	const a = await agent(page, s.url);
	await a.answer(
		await a.ref({
			pr: 8,
			path: TOKEN,
			side: "LEFT",
			line: 41,
			expect: ["const t41 = 41;"],
		}),
	);
	// main takes the PR's first commit in: the head's merge base moves up.
	gitIn(p)("update-ref", "refs/heads/main", first);

	const link = (await openAnswer(page)).getByTestId("agent-code-link");
	const popup = page.waitForEvent("popup");
	await link.click();
	const tab = await popup;
	await expect(
		fileSection(tab, TOKEN).getByTestId("landing-hint"),
	).toContainText("is from another commit");
	await expect(picked(tab, TOKEN, "LEFT", 41)).not.toHaveAttribute(
		"aria-pressed",
		"true",
	);
});

test("a link to lines the diff hides shows them, then lands: new, old, and a range over a hunk's edge; nothing is marked", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	pushOther(p, 8, p.mergeBase, refresh());
	const s = await agentCrb({ configured: false });
	await page.goto(s.url);
	const a = await agent(page, s.url);
	const at = (side: string, startLine: number, line: number, text: string[]) =>
		a.ref({ pr: 8, path: TOKEN, side, startLine, line, expect: text });
	const t = (n: number) => `const t${n} = ${n};`;
	await a.answer(
		[
			await at("RIGHT", 3, 4, [t(3), t(4)]),
			await at("LEFT", 12, 12, [t(12)]),
			await at("RIGHT", 33, 41, [
				...[33, 34, 35, 36, 37, 38, 39].map(t),
				LOWER[40] as string,
				LOWER[41] as string,
			]),
			`\`${CLIENT}:5-6\``,
		].join(" and "),
	);
	const links = (await openAnswer(page)).getByTestId("agent-code-link");
	const open = async (i: number) => {
		const popup = page.waitForEvent("popup");
		await links.nth(i).click();
		return popup;
	};
	const first = await open(0);
	await expectLanded(first, TOKEN, "RIGHT", 3, 4);
	await expect(first.getByTestId("landing-hint")).toHaveCount(0);
	// Shown, not marked: the count is the diff's lines, all to read.
	await expect(progress(first)).toHaveAttribute(
		"aria-valuetext",
		/\b0 \/ 6 lines reviewed/,
	);
	const old = await open(1);
	// An unchanged line has one row, named by its new number: here the same.
	await expectLanded(old, TOKEN, "RIGHT", 12, 12);
	const across = await open(2);
	await expectLanded(across, TOKEN, "RIGHT", 33, 41);
	// path:line of this PR, as any answer writes it.
	await links.nth(3).click();
	await expectLanded(page, CLIENT, "RIGHT", 5, 6);
});

test("a link to a PR whose review is open already, two pushes behind: its lines, no doubt about the commit", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	const first = pushOther(p, 8, p.mergeBase, { "first.ts": "first();\n" });
	const s = await agentCrb({ configured: false });
	// Open on the first push, and read there.
	await page.goto(s.url);
	await page.goto(new URL(`/pr/${p.ownerRepo}/8`, s.url).href);
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}$/);
	const read = pushOther(p, 8, first, refresh());
	await page.goto(s.url);
	const a = await agent(page, s.url);
	const link = await a.ref(REFRESH);
	expect(link).toContain(`/8/${read}/`);
	await a.answer(link);
	// A normal push on top, which nothing here has fetched.
	pushOther(p, 8, read, {
		[TOKEN]: `// one\n// two\n${edit(token, LOWER)}`,
	});
	const popup = page.waitForEvent("popup");
	await (await openAnswer(page)).getByTestId("agent-code-link").click();
	const tab = await popup;
	await expectLanded(tab, TOKEN, "RIGHT", 40, 42);
	expect(new URL(tab.url()).searchParams.get("head")).toBe(read);
	await expect(tab.getByTestId("commit-notice")).toHaveCount(0);
});

test("a link that puts another PR's commit under this one says so before anything can be marked", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	const other = pushOther(p, 8, p.mergeBase, refresh());
	const s = await agentCrb({ configured: false });
	await page.goto(s.url);
	const a = await agent(page, s.url);
	// Written by hand while GitHub can't say what the PR's commits were: crb
	// can't prove it wrong, so the answer goes through.
	p.editScenario((x) => {
		x.unavailable = { match: "PrHeads", times: "always" };
	});
	await a.answer(
		`[token.ts](crb:code/${p.ownerRepo}/${p.number}/${other}/${TOKEN}:40)`,
	);
	p.editScenario((x) => {
		delete x.unavailable;
	});
	await (await openAnswer(page)).getByTestId("agent-code-link").click();
	const notice = page.getByTestId("commit-notice");
	await expect(notice).toHaveText(
		`${other.slice(0, 7)} isn't a commit of #${p.number}`,
	);
	await expect(page.getByTestId("ps-newer")).toHaveCount(0);
	await expect(page.getByTestId("ps-dot-ps1")).toHaveCount(0);
	await expectNoPageOverflow(page);
});

test("a link to this PR opens here, in the since view the agent read; Back returns", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	const h1 = p.head();
	const s = await agentCrb({ configured: false });
	const u = new URL(s.url);
	const api = async (path: string, body?: unknown) => {
		const res = await page.request.fetch(
			`${u.origin}/api${u.pathname}${path}${u.search}`,
			body ? { method: "POST", data: body } : {},
		);
		expect(res.ok(), await res.text()).toBe(true);
		return res.json();
	};
	const markAll = async (query = "") => {
		const v = (await (
			await page.request.get(
				`${u.origin}/api${u.pathname}/review?${new URLSearchParams([...u.searchParams, ...new URLSearchParams(query)])}`,
			)
		).json()) as {
			revision: string;
			files: { clusters: { key: string }[] }[];
		};
		await api("/review/states", {
			revision: v.revision,
			changes: v.files.flatMap((f) =>
				f.clusters.map((c) => ({ key: c.key, state: "reviewed" })),
			),
		});
	};
	await markAll();
	const h2 = p.moveHead({
		message: "more",
		files: {
			[CLIENT]: edit(client, {
				20: "retry(1);",
				21: "retry(2);",
				30: "again();",
			}),
		},
	});
	await api("/refresh", {});
	await markAll(`head=${h2}`);
	await page.goto(s.url);
	const a = await agent(page, s.url);
	await a.ask({ target: { patchset: 2 }, from: { patchset: 1 } });
	const since = await a.ref({
		path: CLIENT,
		line: 30,
		expect: ["again();"],
	});
	expect(since).toContain(`from=${h1}`);
	const removed = await a.ref({
		path: CLIENT,
		side: "LEFT",
		line: 30,
		expect: ["const c30 = 30;"],
	});
	// Unchanged since PS1: hidden there until the link shows it.
	const hidden = await a.ref({
		path: CLIENT,
		side: "LEFT",
		startLine: 4,
		line: 5,
		expect: ["const c4 = 4;", "const c5 = 5;"],
	});
	await a.answer(`Since: ${since}, for ${removed}; see ${hidden}.`);

	const links = (await openAnswer(page)).getByTestId("agent-code-link");
	await expect(links.first()).toHaveAttribute("data-opens", "here");
	await expect(links.first().locator("svg")).toHaveCount(0);
	await links.first().click();
	await expectLanded(page, CLIENT, "RIGHT", 30, 30);
	await expect(page.getByTestId("ps-dot-ps2")).toHaveAttribute(
		"data-viewing",
		"true",
	);
	await expect(page.getByTestId("ps-dot-ps1")).toHaveAttribute(
		"data-base",
		"true",
	);
	await page.goBack();
	await expect(page).not.toHaveURL(/\/files/);
	const inSince = () =>
		expect(page.getByTestId("ps-dot-ps1")).toHaveAttribute("data-base", "true");
	const again = async (i: number) => {
		await openAnswer(page);
		await links.nth(i).click();
	};
	await again(1);
	await expectLanded(page, CLIENT, "LEFT", 30, 30);
	await inSince();
	await page.goBack();
	await again(2);
	// A base line both sides keep: picked on its row, the head's line it is.
	await expectLanded(page, CLIENT, "RIGHT", 4, 5);
	await inSince();
});

test("a commit GitHub no longer has is said to be gone, never replaced by the code now", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	pushOther(p, 8, p.mergeBase, refresh());
	const gone = "0123456789".repeat(4);
	const s = await agentCrb({ configured: false });
	await page.goto(s.url);
	const a = await agent(page, s.url);
	// GitHub can't be asked while the agent answers: the answer goes through.
	p.editScenario((x) => {
		x.unavailable = { match: "CodeAt", times: "always" };
	});
	await a.answer(
		`[token.ts:40](crb:code/${p.ownerRepo}/8/${gone}/${TOKEN}:40)`,
	);
	p.editScenario((x) => {
		delete x.unavailable;
	});
	const link = (await openAnswer(page)).getByTestId("agent-code-link");
	const popup = page.waitForEvent("popup");
	await link.click();
	const tab = await popup;
	const panel = tab.getByTestId("code-gone");
	await expect(panel).toContainText("This code is no longer available");
	await expect(
		panel.getByRole("link", { name: "Try on GitHub" }),
	).toHaveAttribute(
		"href",
		`https://github.com/${p.ownerRepo}/blob/${gone}/${TOKEN}#L40`,
	);
	expect(await tapHeight(panel.getByRole("link"))).toBeGreaterThanOrEqual(40);
	await expect(fileSection(tab, TOKEN)).toHaveCount(0);
	await expectNoPageOverflow(tab);
});

test("a first clone keeps the new tab loading, then it lands on the lines; a PR that can't be read says so", async ({
	page,
	pr,
	agentCrb,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	const read = pushOther(p, 8, p.mergeBase, refresh());
	const s = await agentCrb({ configured: false });
	await page.goto(s.url);
	const a = await agent(page, s.url);
	// Checked through GitHub alone: the check never clones.
	await a.answer(
		`[acme/api#8](crb:code/acme/api/8/${read}/${TOKEN}:40-42) and [more](crb:code/acme/api/8/${read}/${TOKEN}:41)`,
	);
	expect(p.ghLog()).not.toMatch(/repo clone acme\/api/);
	p.editScenario((x) => {
		x.hold = ["clone"];
		const view = x.prs[8]?.view;
		if (view) view.url = "https://github.com/acme/api/pull/8";
	});
	const links = (await openAnswer(page)).getByTestId("agent-code-link");
	const popup = page.waitForEvent("popup");
	await links.first().click();
	const tab = await popup;
	await expect(
		tab.getByRole("status", { name: "Opening the PR" }),
	).toBeVisible();
	await expect(tab.getByTestId("first-clone")).toHaveText(
		"Cloning acme/api for the first time, this might take a while",
	);
	await expect(tab.getByTestId("code-gone")).toHaveCount(0);
	release(p.scenarioPath, "clone");
	await expectLanded(tab, TOKEN, "RIGHT", 40, 42);

	// The PR is gone (or private now): the opening page says it.
	await tab.goto(
		new URL(`/pr/acme/api/99?commit=${read}&path=x&line=1`, s.url).href,
	);
	await expect(tab.getByTestId("not-found")).toContainText(
		"PR acme/api#99 not found",
	);
});

test("an address that isn't one is muted words; a suggested comment holds GitHub's link before it is posted", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	test.slow();
	await installClock(page);
	const p = await pr(fixture);
	const read = pushOther(p, 8, p.mergeBase, refresh());
	const s = await agentCrb({ configured: false });
	const u = new URL(s.url);
	const post = async (path: string, data: unknown) => {
		const res = await page.request.post(
			`${u.origin}/api${u.pathname}${path}${u.search}`,
			{ data },
		);
		expect(res.ok(), await res.text()).toBe(true);
	};
	// A definition the reviewer wrote: no tool checked its links.
	await post("/glossary", {
		clientId: "e2e-retry",
		term: "retry",
		synonyms: [],
		definition: "See [token.ts](crb:code/x) for it.",
	});
	await page.goto(s.url);
	const { token: t, mcp } = await joinSession(page, s.url);
	const { link } = await callTool(mcp, "ref", { token: t, ...REFRESH });
	const head = p.head();
	await post("/agent/threads", {
		clientId: "q1",
		text: "Suggest a comment",
		span: {
			subject: "line",
			path: CLIENT,
			commit: head,
			side: "RIGHT",
			line: 20,
			startSide: "RIGHT",
			startLine: 20,
		},
	});
	const q = await callTool(mcp, "next", { token: t });
	await callTool(mcp, "reply", {
		token: t,
		thread: q.thread,
		replyTo: q.replyTo,
		text: `\`\`\`comment\nUse ${String(link)}.\n\`\`\``,
	});
	// The conversation's own link: its card opens on arrival.
	await page.goto(
		reviewPage(
			s.url,
			"files",
			`path=${CLIENT}&line=20&conversation=${String(q.thread)}`,
		),
	);
	const box = page.getByTestId("agent-comment");
	await expect(box).toBeVisible();
	await box.getByRole("button", { name: "Write" }).click();
	await expect(box.getByRole("textbox")).toHaveValue(
		`Use [#8 token.ts:40–42](https://github.com/${p.ownerRepo}/blob/${read}/${TOKEN}#L40-L42).`,
	);

	// The term's card, over the code it is in.
	const term = fileSection(page, CLIENT)
		.locator('tr[data-new-no="21"] [data-glossary]')
		.first();
	if (isMobile) await term.tap();
	else await term.click();
	const bad = page.getByTestId("agent-code-link-bad").first();
	await expect(bad).toHaveText("token.ts");
	await expect(bad).toHaveAccessibleDescription("Not a code link crb can open");
	await expectNoPageOverflow(page);
});
