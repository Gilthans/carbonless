import { mkdirSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import type { Page } from "@playwright/test";
import {
	type Analysis,
	type DecideInput,
	type EditInput,
	type Evidence,
	PATHS,
	type Score,
	type Shown,
	type Source,
	type Target,
	type TriageView,
} from "../src/shared/triage";
import { TRIAGE_LIMITS } from "../src/shared/triageLimits";
import type { ReviewView, StateChange } from "../src/shared/types";
import { homePr } from "../test/fake-gh/scenario";
import { ask, dimension, itemId } from "../test/triage";
import { test } from "./agent-ui";
import { gitRows, pageRows } from "./changed-rows";
import { expectNoPageOverflow, progress } from "./files-ui";
import {
	expect,
	installClock,
	OWNER_REPO,
	PR_NUMBER,
	type Pr,
	reviewPage,
} from "./fixtures";
import { callTool, join } from "./mcp-tools";
import { crbEnv } from "./pr-setup";
import {
	analyze,
	FIRST_PR,
	RUNS_TIMEOUT_MS,
	rowOf,
	SECOND,
	SECOND_PR,
	setup as setupHome,
	slotOf,
	TITLE,
} from "./triage-home-ui";
import {
	analysisLine,
	askBox,
	details,
	evidenceSide,
	overviewPage,
	pathButton,
	push,
	quickReview,
	sessionOf,
	sinceSentBack,
	storeAnalysis,
	storeSentBack,
	summary,
	tile,
	tiles,
	triageOf,
} from "./triage-ui";

/**
 * The triage Overview (CAR-604), principle 2: whatever the agent stores and
 * whatever the reviewer does on the page, no line's state and no count
 * changes, and every changed line git reports stays a row with a box on
 * Files changed. Send Back and Prepare start the head's patch set, as any
 * verdict does: they leave what the same verdict from Final Verdict leaves.
 */

// Its own crb serve: agents join it, and Home's view is in its config.
test.use({ crbServer: "own" });

const text = (...lines: string[]) => `${lines.join("\n")}\n`;
const lines = (name: string, changed: number[]) =>
	Array.from({ length: 20 }, (_, i) =>
		changed.includes(i + 1) ? `${name} ${i + 1} changed` : `${name} ${i + 1}`,
	);
const A = "src/a.ts";
const B = "src/b.ts";
const C = "src/c.ts";
const GONE = "src/gone.ts";
/** Two clusters, one, a new file and a deleted one: every kind of mark has its place. */
const CHANGE = {
	base: {
		[A]: text(...lines("alpha", [])),
		[B]: text(...lines("beta", [])),
		[GONE]: text("gone 1", "gone 2"),
	},
	files: [
		{
			message: "Change four files",
			files: {
				[A]: text(...lines("alpha", [3, 15])),
				[B]: text(...lines("beta", [5])),
				[C]: text("gamma 1", "gamma 2", "gamma 3"),
			},
			delete: [GONE],
		},
	],
};

const api = async <T>(url: string, path: string, body?: unknown) => {
	const u = new URL(url);
	const res = await fetch(`${u.origin}/api${u.pathname}${path}${u.search}`, {
		...(body === undefined
			? {}
			: {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
	});
	const said = await res.text();
	expect(res.status, `${path}: ${said}`).toBe(200);
	return JSON.parse(said) as T;
};
/** Every file's clusters with their states, and every count, as Files changed reads them. */
const reviewOf = (url: string) => api<ReviewView>(url, "/review");

/** One cluster reviewed, one crossed off, one half read; the rest unread. What the review is then. */
async function marked(url: string): Promise<ReviewView> {
	const { revision, files } = await reviewOf(url);
	const key = (path: string, i = 0) => {
		const cluster = files.find((f) => f.path === path)?.clusters[i];
		if (!cluster) throw new Error(`no cluster ${i} in ${path}`);
		return cluster.key;
	};
	const changes: StateChange[] = [
		{ key: key(B), state: "reviewed" },
		{ key: key(GONE), state: "crossed-off" },
		{ key: key(C), state: "unreviewed", reviewedLines: [[0, 1]] },
	];
	await api(url, "/review/states", { revision, changes });
	const view = await reviewOf(url);
	expect(view.progress.lines).toEqual({
		total: 11,
		reviewed: 3,
		crossedOff: 2,
	});
	return view;
}

/** Files changed, the review's address's page: every line git reports as changed is a row with a box. */
async function everyLineShown(page: Page, p: Pr, where: string) {
	await expect(progress(page)).toBeVisible();
	expect((await pageRows(page, where)).rows.sort(), where).toEqual(gitRows(p));
}

const DIMENSIONS = ["blast-radius", "monitoring"] as const;
/** What the agent sends, `n` telling one analysis from the next. */
const sent = (p: Pr, n: number, more: object = {}) => ({
	head: p.head(),
	base: p.mergeBase,
	summary: `Changes four files, says ${n}.`,
	dimensions: DIMENSIONS.map((id) =>
		dimension(id, n % 2 === 0 ? 2 : 4, {
			headline: `Headline ${n}`,
			details: `Details ${n}`,
		}),
	),
	value: [
		{
			title: `Worth it ${n}`,
			details: `Because ${n}`,
			sources: [{ file: A, range: [3, 3] }],
		},
	],
	safety: [{ title: `Safe ${n}`, details: `As ${n}`, sources: [{ file: B }] }],
	asks: [{ text: `Test it ${n}` }, { text: `Explain it ${n}` }],
	recommendation: { path: "quick", reason: "It is small" },
	...more,
});

/** Every suggestion open on the page, as the reviewer's decision on it names it. */
function suggested(
	view: TriageView,
): Pick<DecideInput, "target" | "field" | "value">[] {
	const { analysis: a, asks } = view;
	if (!a) return [];
	const out: ReturnType<typeof suggested> = [];
	const add = (
		target: Target,
		shown: Partial<
			Record<"text" | "title" | "headline" | "details", Shown<string>>
		> & { score?: Shown<number>; addBack?: object },
	) => {
		for (const field of [
			"text",
			"title",
			"headline",
			"details",
			"score",
		] as const) {
			const value = shown[field]?.suggestion?.value;
			if (value !== undefined) out.push({ target, field, value } as never);
		}
		if (shown.addBack) out.push({ target, field: "presence", value: true });
	};
	add({ kind: "summary" }, { text: a.summary });
	for (const d of a.dimensions) add({ kind: "dimension", id: d.id }, d);
	for (const kind of ["value", "safety"] as const) {
		for (const e of a[kind]) add({ kind, id: e.id }, e);
	}
	for (const k of asks) add({ kind: "ask", id: k.id }, k);
	return out;
}

test("an analysis, each recommendation, every hand edit, Accept and Dismiss leave every line as it was", async ({
	page,
	pr,
	agentCrb,
}) => {
	// Several analyses, and every field of one edited by hand: half the default
	// limit on a quiet machine, all of it on a loaded one.
	test.setTimeout(60_000);
	await installClock(page);
	const p = await pr(CHANGE);
	const { url } = await agentCrb({ spawn: false });
	const before = await marked(url);
	const same = async (what: string) =>
		expect(await reviewOf(url), what).toEqual(before);
	await page.goto(reviewPage(url, "overview"));
	const agent = await join(page, url);
	const set = (args: object) =>
		callTool(agent.mcp, "set_triage", { token: agent.token, ...args });

	for (const [n, path] of PATHS.entries()) {
		const args = sent(p, n, { recommendation: { path, reason: "Its reason" } });
		await set({ ...args, dryRun: true });
		await same(`a dry run that recommends ${path}`);
		await set(args);
		await same(`an analysis that recommends ${path}`);
	}

	/** Makes the edit, which must change something (a new revision). */
	const edit = async (
		change: EditInput extends infer T
			? T extends unknown
				? Omit<T, "head" | "analysis">
				: never
			: never,
	) => {
		const { head, analysis: on, rev } = await triageOf(url);
		const view = await api<TriageView>(url, "/triage/edit", {
			head,
			analysis: on?.id ?? null,
			...change,
		});
		const what = JSON.stringify(change);
		expect(view.rev, what).not.toBe(rev);
		await same(what);
		return view;
	};
	const { analysis: shown, asks } = await triageOf(url);
	const id = (item: { id: string } | undefined) => item?.id ?? "";
	const value = { kind: "value", id: id(shown?.value[0]) } as const;
	const safety = { kind: "safety", id: id(shown?.safety[0]) } as const;
	const kept = { kind: "ask", id: id(asks[0]) } as const;
	const gone = { kind: "ask", id: id(asks[1]) } as const;
	const blast = { kind: "dimension", id: DIMENSIONS[0] } as const;
	const texts = [
		{ target: { kind: "summary" }, field: "text" },
		{ target: blast, field: "headline" },
		{ target: blast, field: "details" },
		{ target: value, field: "title" },
		{ target: value, field: "details" },
		{ target: safety, field: "title" },
		{ target: safety, field: "details" },
		{ target: kept, field: "text" },
	] as const;
	for (const on of texts) {
		await edit({ ...on, value: "Reviewed: every line" });
		await edit({ ...on, cleared: true });
		await edit({ ...on, value: "Mine" });
	}
	for (const score of [1, 2, 3, 4, 5] as const) {
		await edit({ target: blast, field: "score", value: score });
	}
	await edit({ target: blast, field: "score", cleared: true });
	await edit({ target: blast, field: "score", value: 3 });
	for (const target of [value, safety, kept, gone]) {
		await edit({ target, removed: true });
		await edit({ target, restored: true });
	}
	const own = (
		await edit({ target: { kind: "ask" }, added: true, value: "My own ask" })
	).asks.at(-1);
	const mine = { kind: "ask", id: id(own) } as const;
	await edit({ target: mine, field: "text", value: "My own, reworded" });
	await edit({ target: mine, removed: true });
	for (const target of [safety, gone]) await edit({ target, removed: true });

	// The agent says otherwise everywhere, each with its reason.
	const why = "The push changed it";
	const again = sent(p, 5);
	const over = async (n: number) => {
		await set({
			...sent(p, n),
			value: again.value.map((v) => ({
				...v,
				id: value.id,
				title: `Now ${n}`,
				details: `Now ${n}`,
			})),
			safety: again.safety.map((v) => ({ ...v, id: safety.id })),
			asks: [kept, gone].map(({ id }) => ({ id, text: `Now ${n}` })),
			suggestions: [
				...texts.map(({ target, field }) => ({ target, field, why })),
				{ target: gone, field: "text", why },
				{ target: blast, field: "score", why },
				...[safety, gone].map((target) => ({
					target,
					field: "presence",
					why,
				})),
			],
		});
		await same(`an analysis that differs from every edit (${n})`);
	};
	for (const decision of ["dismissed", "accepted"] as const) {
		// Dismissed first: a value dismissed isn't offered again, another is
		// (a score of 2, then of 4), and an item once it was edited since.
		if (decision === "accepted") {
			for (const [target, field] of [
				[safety, "title"],
				[gone, "text"],
			] as const) {
				await edit({ target, restored: true });
				await edit({ target, field, value: "Mine again" });
				await edit({ target, removed: true });
			}
		}
		await over(decision === "dismissed" ? 6 : 9);
		const open = suggested(await triageOf(url));
		const of = open.map(({ target, field }) => `${target.kind} ${field}`);
		expect(of).toEqual(
			expect.arrayContaining([
				"summary text",
				"dimension headline",
				"value title",
				"value details",
				"ask text",
				"dimension score",
				"safety presence",
				"ask presence",
			]),
		);
		for (const on of open) {
			const { head, analysis: a, rev } = await triageOf(url);
			const view = await api<TriageView>(url, "/triage/suggestion", {
				head,
				analysis: a?.id,
				...on,
				decision,
			});
			const what = `${decision}: ${JSON.stringify(on)}`;
			expect(view.rev, what).not.toBe(rev);
			await same(what);
		}
	}

	// And as Files changed shows it.
	await page.goto(reviewPage(url, "files"));
	await everyLineShown(page, p, "after every edit");
});

/** The PR on the reviewer's Home, whose turn it is. */
function onHome(p: Pr, workdir: string) {
	const config = joinPath(workdir, "config", "carbonless");
	mkdirSync(config, { recursive: true });
	writeFileSync(
		joinPath(config, "config.json"),
		JSON.stringify({ views: [{ name: "My PRs", repos: [OWNER_REPO] }] }),
	);
	p.editScenario((s) => {
		s.repos = {
			[OWNER_REPO]: {
				prs: [
					homePr({
						repo: OWNER_REPO,
						number: PR_NUMBER,
						title: TITLE,
						author: "maya-k",
						requested: [s.user.login],
					}),
				],
			},
		};
	});
}
const toHome = (page: Page) =>
	expect(page).toHaveURL((u) => u.pathname === "/");
const toFiles = (page: Page) =>
	expect(page).toHaveURL((u) => u.pathname.endsWith("/files"));

test("each path leaves every line as it was and on Files changed, and the size is what Files changed has", async ({
	page,
	pr,
	agentCrb,
	workdir,
}) => {
	// Four walks through every line of Files changed.
	test.setTimeout(90_000);
	await installClock(page);
	const p = await pr({
		...CHANGE,
		overview: { title: TITLE, author: { login: "maya-k" } },
	});
	onHome(p, workdir);
	const { url } = await agentCrb({ configured: false });
	const before = await marked(url);
	await storeAnalysis(p, url, crbEnv(workdir), {
		asks: [ask(1), ask(2)],
		recommendation: { path: "quick", reason: "It is small" },
	});
	const overview = reviewPage(url, "overview");
	/** On Files changed, as the page has it now: each line, and the server's states. */
	const same = async (path: string) => {
		await everyLineShown(page, p, path);
		expect(await reviewOf(url), path).toEqual(before);
		await page.goto(overview);
	};
	const files = reviewPage(url, "files");

	await page.goto(overview);
	await join(page, url);
	const git = gitRows(p);
	const size = `4 files +${git.filter((r) => / n/.test(r)).length} \u2212${git.filter((r) => / o/.test(r)).length}`;
	await expect(
		quickReview(page).getByRole("img", { name: size }),
	).toBeVisible();
	await expect(overviewPage(page).getByRole("img", { name: size })).toHaveCount(
		2,
	);

	await quickReview(page).click();
	await toFiles(page);
	// Recorded behind the page.
	await expect.poll(async () => (await triageOf(url)).path?.path).toBe("quick");
	await same("Quick Review");

	await pathButton(page, "Snooze").click();
	await page
		.getByRole("dialog", { name: "Snooze" })
		.getByRole("button", { name: /^Tomorrow/ })
		.click();
	await toHome(page);
	await page.goto(files);
	await same("Snooze");

	await pathButton(page, "Prepare For Review 2 asks").click();
	await toFiles(page);
	await same("Prepare For Review");

	await pathButton(page, "Send Back 2 asks").click();
	await toHome(page);
	await page.goto(files);
	await same("Send Back");
	expect((await triageOf(url)).path).toMatchObject({
		path: "send-back",
		post: { state: "posted" },
	});
});

/** The lines read or crossed off, by their file and text: what a push can't renumber. */
const readLines = (view: ReviewView): string[] =>
	view.files
		.flatMap((f) =>
			f.clusters.flatMap((c) => {
				// As its line indexes count them: the removed ones first.
				const all = [
					...c.removed.map((l) => `${f.path} -${l}`),
					...c.added.map((l) => `${f.path} +${l}`),
				];
				if (c.state !== "unreviewed") return all;
				return [...(c.reviewedLines ?? []), ...(c.crossedLines ?? [])].flatMap(
					([from, to]) => all.slice(from, to),
				);
			}),
		)
		.sort();

for (const { press, verdict, says } of [
	{
		press: "Send Back",
		verdict: "Request changes",
		says: "You requested changes",
	},
	{ press: "Prepare For Review", verdict: "Comment", says: "You commented" },
]) {
	test(`${press} leaves what ${verdict} from Final Verdict leaves: on a first look, and after a push past the marks`, async ({
		page,
		pr,
		agentCrb,
		workdir,
	}) => {
		// Two whole crbs, two verdicts on each.
		test.setTimeout(120_000);
		await installClock(page);
		const p = await pr({
			...CHANGE,
			overview: { author: { login: "maya-k" } },
		});
		const one = await agentCrb({ configured: false });
		// Another clone and state: the same reviewer, who never saw the Overview.
		const cache = { XDG_CACHE_HOME: `${workdir}/cache-2` };
		const other = await agentCrb({
			configured: false,
			state: "state-2",
			env: cache,
		});
		await storeAnalysis(p, one.url, crbEnv(workdir), { asks: [ask(1)] });
		await page.goto(reviewPage(one.url, "overview"));
		// Prepare is for a connected agent.
		await join(page, one.url);
		const both = [one.url, other.url];
		const refresh = () =>
			page.getByRole("button", { name: "Refresh", exact: true }).click();
		/**
		 * The same verdict on each, patch set `n` started by it. After a push
		 * each page is waited for until it shows the new head: a press names
		 * the head its page has, whatever the server knows by then. The other
		 * crb first: both post to one GitHub, and a verdict on a head it has
		 * no patch set of would leave its card nothing to compare with.
		 */
		const verdicts = async (n: number) => {
			await page.goto(reviewPage(other.url, "verdict", `?head=${p.head()}`));
			const card = page.getByTestId("verdict-card-tab");
			if (n > 1) {
				await refresh();
				// With a verdict before it, the card names the commit it goes on.
				await expect(card.getByTestId("verdict-approve")).toHaveAccessibleName(
					new RegExp(`^Approve .*${p.head().slice(0, 7)}$`),
				);
			}
			await card.getByRole("checkbox", { name: "Include a message" }).check();
			await card.getByRole("textbox", { name: "Message" }).fill("Please test");
			await card.getByRole("button", { name: verdict, exact: true }).click();
			await expect(card.getByTestId("your-verdict")).toContainText(says);
			await expect
				.poll(async () => (await sessionOf(other.url)).patchset)
				.toBe(n);

			await page.goto(reviewPage(one.url, "overview"));
			if (n > 1) {
				await refresh();
				await expect(analysisLine(page).getByText("Older push")).toBeVisible();
			}
			await pathButton(page, `${press} 1 ask`).click();
			await (press === "Send Back" ? toHome : toFiles)(page);
			expect((await sessionOf(one.url)).patchset).toBe(n);
			return Promise.all(both.map(reviewOf));
		};

		const [first, theirs] = await verdicts(1);
		expect(first).toEqual(theirs);
		expect(first).toMatchObject({
			patchset: 1,
			progress: { lines: { total: 11, reviewed: 0, crossedOff: 0 } },
		});

		const [was] = await Promise.all(both.map(marked));
		// Read lines kept, one reworked, others added; an unread one too.
		push(p, {
			[B]: text(...lines("beta", [5, 12])),
			[C]: text("gamma 1, reworded", "gamma 2", "gamma 3"),
		});
		const [second, theirSecond] = await verdicts(2);
		expect(second).toEqual(theirSecond);
		expect(second).toMatchObject({ patchset: 2 });
		const read = readLines(second as ReviewView);
		expect(read.length).toBeGreaterThan(0);
		expect(readLines(was as ReviewView)).toEqual(expect.arrayContaining(read));
		expect(read.join()).not.toContain("reworded");
		await page.goto(reviewPage(one.url, "files", "?from=branch"));
		await everyLineShown(page, p, `after ${press} past a push`);
	});
}

test("Home's Analyze leaves every line as it was, of a review begun and of one never opened", async ({
	page,
	workdir,
	pr,
	agentCrb,
}) => {
	test.setTimeout(RUNS_TIMEOUT_MS);
	const { p, crb, home } = await setupHome(
		{ workdir, pr, agentCrb },
		{ listed: [FIRST_PR, SECOND_PR], change: CHANGE },
	);
	const before = await marked(crb.url);
	await page.goto(home);
	const first = rowOf(page, TITLE);
	const coverage = first.locator('[data-col="coverage"]');
	await expect(coverage).not.toBeEmpty();
	const count = await coverage.innerHTML();
	const second = rowOf(page, SECOND);
	for (const row of [first, second]) {
		await analyze(row).click();
		await expect(
			slotOf(row).getByRole("link", { name: /^Quick Review suggested/ }),
		).toBeVisible({ timeout: 30_000 });
	}
	expect(await reviewOf(crb.url)).toEqual(before);
	expect((await triageOf(crb.url)).analysis?.head).toBe(p.head());
	await page.reload();
	await expect(coverage).not.toBeEmpty();
	expect(await coverage.innerHTML()).toBe(count);

	// Never opened: still nothing read, and no patch set.
	await expect(second.locator('[data-col="coverage"]')).toBeEmpty();
	await slotOf(second).getByRole("link").click();
	await expect(page).toHaveURL(/\/r\/[0-9a-z]{26}\/overview$/);
	await expect(summary(page)).toBeVisible();
	const url = page.url().replace(/\/overview$/, "");
	expect(await reviewOf(url)).toMatchObject({
		patchset: null,
		progress: { lines: { total: 11, reviewed: 0, crossedOff: 0 } },
	});
});

/** `n` characters: words, or one word that has nowhere to break. */
const FILL = {
	words: (n: number) =>
		"Retried deliveries keep their order and their idempotency key "
			.repeat(Math.ceil(n / 60))
			.slice(0, n - 1)
			.trimEnd()
			.padEnd(n, "."),
	"one word": (n: number) => "Internationalization".repeat(n).slice(0, n),
};
const L = TRIAGE_LIMITS;
const upTo = <T>(n: number, make: (i: number) => T): T[] =>
	Array.from({ length: n }, (_, i) => make(i));

/** An analysis with every text, list and source at its limit; `scores`: each dimension's. */
function longest(
	fill: (n: number) => string,
	scores: Score,
): Partial<Analysis> {
	const sources = [
		{ file: `${"d/".repeat(300)}${"f".repeat(L.path - 603)}.ts` },
		{ check: fill(L.check) },
		{ description: fill(L.quote) },
		{ link: `https://example.com/${"p".repeat(L.link - 20)}` },
	] satisfies Source[];
	const item = (i: number): Evidence => ({
		id: itemId(i),
		title: fill(L.title),
		details: fill(L.details),
		sources,
	});
	return {
		summary: fill(L.summary),
		dimensions: upTo(L.dimensions, (i) => ({
			id: `d${i}`,
			// The known long ones, then the longest there can be.
			name:
				["Internationalization", "Backward compatibility of the API"][i] ??
				fill(L.name),
			question: fill(L.question),
			score: scores,
			headline: fill(L.headline),
			details: fill(L.details),
			examples: {
				low: fill(L.example),
				mid: fill(L.example),
				high: fill(L.example),
			},
		})),
		value: upTo(L.evidence, (i) => item(20 + i)),
		safety: upTo(L.evidence, (i) => item(30 + i)),
		asks: upTo(L.asks, (i) => ({
			id: itemId(i),
			text: fill(L.ask),
			why: fill(L.askWhy),
			dimension: `d${i % L.dimensions}`,
		})),
		recommendation: { path: "prepare", reason: fill(L.reason) },
	};
}

/**
 * What of the Overview's text or icons can't be read: outside its tile or
 * card, cut by a box with no "…", or over another. A text cut with "…" is
 * meant to be: the whole of it is a tooltip or a press away.
 */
const unreadable = (page: Page) =>
	overviewPage(page).evaluate((root) => {
		type Box = { left: number; top: number; right: number; bottom: number };
		const cut = (a: Box, b: Box): Box => ({
			left: Math.max(a.left, b.left),
			top: Math.max(a.top, b.top),
			right: Math.min(a.right, b.right),
			bottom: Math.min(a.bottom, b.bottom),
		});
		const wide = (b: Box) => b.right - b.left;
		const tall = (b: Box) => b.bottom - b.top;
		const parts: { of: Node; what: string; at: Box }[] = [];
		const wrong = new Set<string>();
		const look = (
			of: Node,
			el: Element,
			what: string,
			rects: Iterable<DOMRect>,
		) => {
			if (
				!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
			)
				return;
			const card = (
				el.closest('[data-testid="dimension-tile"], a, button, section') ?? root
			).getBoundingClientRect();
			for (const r of rects) {
				// A line's box is taller than its letters.
				const trim = r.height * 0.2;
				const own: Box = {
					left: r.left,
					right: r.right,
					top: r.top + trim,
					bottom: r.bottom - trim,
				};
				let at = own;
				let meant = false;
				for (
					let p: Element | null = el;
					p && p !== root.parentElement;
					p = p.parentElement
				) {
					const s = getComputedStyle(p);
					if (s.position === "absolute" && p.clientWidth <= 1) {
						at = { ...at, right: at.left };
						meant = true;
						break;
					}
					if (s.overflowX === "visible" && s.overflowY === "visible") continue;
					if (
						s.textOverflow === "ellipsis" ||
						(s.webkitLineClamp !== "none" && s.webkitLineClamp !== "") ||
						s.overflowX === "auto"
					)
						meant = true;
					at = cut(at, p.getBoundingClientRect());
				}
				const gone = wide(own) - wide(at) > 1 || tall(own) - tall(at) > 1;
				if (gone && !meant) wrong.add(`cut off: ${what}`);
				if (wide(at) <= 1 || tall(at) <= 1) continue;
				if (
					at.left < card.left - 0.5 ||
					at.right > card.right + 0.5 ||
					at.top < card.top - 0.5 ||
					at.bottom > card.bottom + 0.5
				)
					wrong.add(`outside its box: ${what}`);
				parts.push({ of, what, at });
			}
		};
		const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		const range = document.createRange();
		for (let n = texts.nextNode(); n; n = texts.nextNode()) {
			const { parentElement: el, textContent } = n;
			if (!el || !textContent?.trim()) continue;
			range.selectNodeContents(n);
			look(n, el, textContent.trim().slice(0, 40), range.getClientRects());
		}
		for (const el of root.querySelectorAll("svg, img")) {
			const name = el.getAttribute("aria-label") ?? el.getAttribute("class");
			look(el, el, `icon ${name}`, [el.getBoundingClientRect()]);
		}
		for (const el of root.querySelectorAll('[data-testid="dimension-tile"]')) {
			const over = el.scrollHeight - el.clientHeight;
			if (over > 1) wrong.add(`${over}px under its tile: ${el.textContent}`);
		}
		parts.sort((a, b) => a.at.top - b.at.top);
		for (const [i, a] of parts.entries()) {
			for (const b of parts.slice(i + 1)) {
				if (b.at.top >= a.at.bottom) break;
				// A text cut with "…" has the box of its whole line too.
				if (a.of === b.of) continue;
				const both = cut(a.at, b.at);
				if (wide(both) > 1 && tall(both) > 1)
					wrong.add(`over each other: ${a.what} / ${b.what}`);
			}
		}
		return [...wrong].slice(0, 20);
	});

for (const [kind, fill] of Object.entries(FILL)) {
	test(`the longest every limit allows, in ${kind}: nothing cut off or over another, no sideways scroll`, async ({
		page,
		pr,
		agentCrb,
		workdir,
		isMobile,
	}) => {
		const p = await pr({
			...CHANGE,
			overview: { author: { login: "maya-k" } },
		});
		const { url } = await agentCrb({ configured: false });
		const env = crbEnv(workdir);
		await storeAnalysis(p, url, env, longest(fill, 2));
		const edit = async (change: object) => {
			const { head, analysis: on } = await triageOf(url);
			await api(url, "/triage/edit", { head, analysis: on?.id, ...change });
		};
		const dimensionsAt = upTo(
			L.dimensions,
			(i) => ({ kind: "dimension", id: `d${i}` }) as const,
		);
		const summaryAt = { kind: "summary" } as const;
		const titleAt = { kind: "value", id: itemId(20) } as const;
		for (const target of dimensionsAt) {
			await edit({ target, field: "score", value: 3 });
		}
		// Some with the agent's as a suggestion, the others as long as it is.
		const reworded = dimensionsAt.slice(0, 4);
		for (const target of reworded) {
			await edit({ target, field: "headline", value: "Mine" });
		}
		await edit({ target: summaryAt, field: "text", value: "Mine" });
		await edit({ target: titleAt, field: "title", value: "Mine" });
		for (let i = L.asks; i < L.pageAsks; i++) {
			await edit({
				target: { kind: "ask" },
				added: true,
				value: `${i} ${fill(L.ask - 3)}`,
			});
		}
		const { asks } = await triageOf(url);
		expect(asks).toHaveLength(L.pageAsks);
		await storeSentBack(p, url, env);
		const head = push(p, { [B]: text(...lines("beta", [5, 12])) });
		const said = longest(fill, 5);
		const why = fill(L.suggestionWhy);
		await storeAnalysis(p, url, env, {
			...said,
			head,
			suggestions: [
				...dimensionsAt.map((target) => ({
					target,
					field: "score" as const,
					why,
				})),
				...reworded.map((target) => ({
					target,
					field: "headline" as const,
					why,
				})),
				{ target: summaryAt, field: "text", why },
				{ target: titleAt, field: "title", why },
			],
			previousAsks: asks.map(({ id }, i) => ({
				ask: id,
				status: (["answered", "partly", "open"] as const)[i % 3] ?? "open",
				why: fill(L.previousAskWhy),
				sources: said.value?.[0]?.sources ?? [],
			})),
		});
		// Set by hand again, so moved too: every mark a tile can have at once.
		for (const target of dimensionsAt) {
			await edit({ target, field: "score", value: 4 });
		}
		await page.goto(reviewPage(url, "overview"));
		await page.getByRole("button", { name: "Refresh", exact: true }).click();
		await expect(sinceSentBack(page).getByRole("listitem")).toHaveCount(
			L.previousAsks,
		);
		await expect(tiles(page)).toHaveCount(L.dimensions);
		await expect(tiles(page).locator("[data-moved]")).toHaveCount(L.dimensions);
		const names = await tiles(page)
			.locator("[data-triage-tile]")
			.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
		// Everything that opens, open.
		await tiles(page).nth(2).locator("[data-triage-tile]").click();
		for (const side of ["Valuable", "Safe"] as const) {
			const first = evidenceSide(page, side).getByRole("listitem").first();
			await first.getByRole("button", { name: /^Details of/ }).click();
			await first.locator('button[data-source="quote"]').click();
		}
		// A tile cuts a long headline with "…": its details have the whole.
		expect(names[2]).toContain("Mine");
		await expect(
			overviewPage(page).getByRole("group", {
				name: /suggests, for .*headline/,
			}),
		).toContainText(fill(L.headline));
		for (const width of isMobile ? [412, 360] : [1280, 1000, 700]) {
			await page.setViewportSize({ width, height: 900 });
			await expectNoPageOverflow(page);
			expect(await unreadable(page), `at ${width}`).toEqual([]);
			// The longest popups: a dimension's ?, and why a path is suggested.
			for (const opener of [
				tiles(page)
					.nth(2)
					.getByRole("button", { name: /^About / }),
				overviewPage(page).getByRole("note").filter({ hasText: "Suggested" }),
			]) {
				await opener.focus();
				const tip = page.locator('[role="tooltip"]:visible');
				await expect(tip).toHaveCount(1);
				const box = await tip.boundingBox();
				expect(box?.x).toBeGreaterThanOrEqual(0);
				expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
				expect(box?.y).toBeGreaterThanOrEqual(0);
				expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(900);
				expect(
					await tip.evaluate((el) => [
						el.scrollWidth - el.clientWidth,
						el.scrollHeight - el.clientHeight,
					]),
				).toEqual([0, 0]);
				await page.keyboard.press("Escape");
			}
		}
		await askBox(page).getByRole("button", { name: "Preview" }).click();
		await expect(askBox(page).getByTestId("asks-preview")).toBeVisible();
		await expectNoPageOverflow(page);
		expect(await unreadable(page), "the preview").toEqual([]);
	});
}

/** Where the keyboard is on the Overview: what a press would do, and how it looks. */
interface Stop {
	/** Its place among all that should be reached, in the page's order, and how many those are: a group of radios is one. */
	n: number;
	of: number;
	name: string;
	/** The part of the page it is in. */
	part: string;
	box: { left: number; top: number; right: number };
	/** Why its focus can't be seen; null when it can. */
	unseen: string | null;
}

/** The stop the keyboard is on; null once it is off the Overview. */
const stopOf = (page: Page) =>
	overviewPage(page).evaluate((root): Stop | null => {
		const el = document.activeElement;
		if (!el || !root.contains(el)) return null;
		const list = [
			...root.querySelectorAll(
				"a[href], button:not([disabled]), textarea, input, [role=link], [tabindex='0']",
			),
		].filter(
			(x) =>
				x.checkVisibility({ visibilityProperty: true }) &&
				!(x instanceof HTMLInputElement && x.type === "radio" && !x.checked),
		);
		const nameOf = (x: Element) =>
			x.getAttribute("aria-label") ?? x.textContent?.trim() ?? "";
		const group = el.closest(
			"section[aria-label]:not([aria-label=Overview]), section[aria-labelledby], [role=group][aria-label=Analysis]",
		);
		const heading = group?.getAttribute("aria-labelledby");
		const r = el.getBoundingClientRect();
		const hit = document.elementFromPoint(
			r.left + r.width / 2,
			r.top + r.height / 2,
		);
		// Its own ring, or that of the box around it (a text box's).
		const ringed = [el, el.parentElement, el.parentElement?.parentElement]
			.filter((x) => x instanceof Element)
			.some((x) => {
				const s = getComputedStyle(x);
				return (
					(s.outlineStyle !== "none" &&
						Number.parseFloat(s.outlineWidth) > 0) ||
					/ 0px 0px 0px [1-9.]+px/.test(s.boxShadow)
				);
			});
		return {
			n: list.indexOf(el),
			of: list.length,
			name: nameOf(el).slice(0, 60),
			part: group
				? heading
					? (document.getElementById(heading)?.textContent ?? "")
					: nameOf(group)
				: "",
			box: { left: r.left, top: r.top + window.scrollY, right: r.right },
			unseen: !ringed
				? "no ring"
				: !hit || !(el.contains(hit) || hit.contains(el))
					? "under something, or off the screen"
					: null,
		};
	});

test("the keyboard goes from the top of the Overview to its last button, each stop seen, and back", async ({
	page,
	pr,
	agentCrb,
	workdir,
	isMobile,
}) => {
	const p = await pr({
		...CHANGE,
		overview: { author: { login: "maya-k" }, body: "Four files change." },
	});
	const { url } = await agentCrb({ configured: false });
	const env = crbEnv(workdir);
	const dimensions = (score: Score) =>
		["Blast radius", "Monitoring", "Fixability"].map((name, i) =>
			dimension(`d${i}`, score, { name }),
		);
	const item = (i: number): Evidence => ({
		id: itemId(i),
		title: `Evidence ${i}`,
		details: "Its details",
		sources: [
			{ file: A, range: [3, 3] },
			{ description: "Four files change." },
		],
	});
	const all = {
		value: [item(20), item(21)],
		safety: [item(30), item(31)],
		recommendation: { path: "prepare", reason: "It is large" },
	} satisfies Partial<Analysis>;
	await storeAnalysis(p, url, env, {
		...all,
		dimensions: dimensions(2),
		asks: [ask(1), ask(2)],
	});
	const { head: at, analysis: on } = await triageOf(url);
	await api(url, "/triage/edit", {
		head: at,
		analysis: on?.id,
		target: { kind: "dimension", id: "d2" },
		field: "score",
		value: 3,
	});
	await storeSentBack(p, url, env);
	const head = push(p, { [B]: text(...lines("beta", [5, 12])) });
	await storeAnalysis(p, url, env, {
		...all,
		head,
		dimensions: dimensions(4),
		asks: [ask(3, { why: "Its reason", dimension: "d1" })],
		suggestions: [
			{
				target: { kind: "dimension", id: "d2" },
				field: "score",
				why: "The push changed it",
			},
		],
		previousAsks: [1, 2].map((i) => ({
			ask: itemId(i),
			status: "partly" as const,
			why: "Half of it",
			sources: [{ file: B, range: [5, 5] }],
		})),
	});
	await page.setViewportSize(
		isMobile ? { width: 360, height: 780 } : { width: 1280, height: 900 },
	);
	await page.goto(reviewPage(url, "overview"));
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(sinceSentBack(page).getByRole("link")).toHaveCount(2);
	// The last tile of its row at both widths: its details are right under it.
	await tile(page, "Fixability").click();
	await expect(
		details(page, "Fixability").getByRole("button", { name: /^Accept/ }),
	).toBeVisible();

	await expect(overviewPage(page).locator("[aria-busy=true]")).toHaveCount(0);
	await page
		.getByRole("navigation", { name: "PR pages" })
		.getByRole("link")
		.last()
		.focus();
	let stop: Stop | null = null;
	for (let i = 0; i < 10 && !stop; i++) {
		await page.keyboard.press("Tab");
		stop = await stopOf(page);
	}
	const count = stop?.of ?? 0;
	expect(count).toBeGreaterThan(40);
	const stops: Stop[] = [];
	while (stop && stops.length <= count) {
		stops.push(stop);
		await page.keyboard.press("Tab");
		stop = await stopOf(page);
	}
	// All of them, once each, in the page's order, and then out of it.
	expect(stops.map((s) => s.n)).toEqual(upTo(count, (i) => i));
	expect(stops.filter((s) => s.unseen)).toEqual([]);
	expect(stops.at(-1)?.name).toMatch(/^Snooze/);
	const parts = stops
		.map((s) => s.part)
		.filter((part, i, list) => part !== list[i - 1]);
	expect(parts).toEqual([
		"",
		"Analysis",
		"Since you sent it back",
		"Summary",
		"Dimensions",
		"Fixability: details",
		"Valuable",
		"Safe",
		"Ask the author",
		"",
	]);
	// Down the page, or to the right: never back up on the same side.
	for (const [i, b] of stops.entries()) {
		const a = stops[i - 1];
		if (!a) continue;
		expect(
			b.box.top >= a.box.top - 12 || b.box.left >= a.box.right - 1,
			`${a.name} to ${b.name}`,
		).toBe(true);
	}
	// And back up the same way: nothing holds the keyboard.
	const back: number[] = [];
	for (let i = 0; i < count + 5 && back.at(-1) !== 0; i++) {
		await page.keyboard.press("Shift+Tab");
		const at = await stopOf(page);
		if (at) back.push(at.n);
	}
	expect(back).toEqual(upTo(count, (i) => count - 1 - i));
});
