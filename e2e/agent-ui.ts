import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import {
	type AcpScenario,
	FAKE_ACP_BIN,
	writeAcpScenario,
} from "../test/fake-acp/scenario";
import type { Scenario } from "../test/fake-gh/scenario";
import { fileSection, openFiles } from "./files-ui";
import {
	test as base,
	CrbExitError,
	expect,
	OWNER_REPO,
	PR_NUMBER,
	type Pr,
	type PrOptions,
	runCli,
	type Served,
	startServe,
	stopChild,
	untimed,
} from "./fixtures";
import { crbEnv } from "./pr-setup";

/**
 * The reviewer's agent in e2e: a crb serve with the fake ACP agent
 * (test/fake-acp) first on PATH, its scenario and log in the test's
 * workdir, and (unless `configured: false`) a config.json naming it and
 * the review's Spawn pressed (a configured agent never starts by itself).
 */

/** A .ts file whose lines are highlighted (selectText waits for a token). */
export const CALC = "src/calc.ts";
const base_ = Array.from(
	{ length: 12 },
	(_, i) => `export const v${i + 1} = ${i + 1};`,
);
export const fixture: PrOptions = {
	base: { [CALC]: `${base_.join("\n")}\n` },
	files: [
		{
			message: "calc",
			files: {
				[CALC]: `${base_
					.map((l, i) => (i === 2 ? "export const total = v1 + v2;" : l))
					.join("\n")}\n`,
			},
		},
	],
};

export interface AgentCrb {
	/** The review's URL (`crb <pr>`'s). */
	url: string;
	/** The serve running now (`start`'s, after a restart). */
	readonly served: Served;
	/** Stops it (pages first go blank, so nothing polls it). */
	stop: () => Promise<void>;
	/** Starts it again, stopped, on the same port and dirs: `url` still works. */
	start: () => Promise<void>;
}

export interface AgentOptions {
	scenario?: AcpScenario;
	/** Write config.json naming the fake agent (default true). */
	configured?: boolean;
	/** Another state dir: a second server on the same cache and config. */
	state?: string;
	/** crb <pr>'s own flags (--viewer, --as-of). */
	args?: string[];
	/** Extra environment for the serve (e.g. test-only CRB_JOIN_GRACE_GATE). */
	env?: NodeJS.ProcessEnv;
	/** Press Spawn in the review once it is open (default: when configured). */
	spawn?: boolean;
}

/**
 * The reviewer's Spawn in the review at `url` (`crb <pr>`'s link): POST
 * /agent/start, as the setup modal's Spawn and the chip's Start do.
 */
export async function spawnAgent(url: string): Promise<void> {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	const res = await fetch(
		`${u.origin}/api/r/${id}/agent/start${key ? `?${new URLSearchParams({ key })}` : ""}`,
		{ method: "POST" },
	);
	if (!res.ok) {
		throw new Error(`Spawn answered ${res.status}: ${await res.text()}`);
	}
}

/**
 * Opens the review conversation in the review at `url` with the reviewer's
 * `text` (POST /agent/threads with `review: true`, as the drawer's first
 * message does).
 */
export async function askReviewByApi(url: string, text: string): Promise<void> {
	const u = new URL(url);
	const id = /^\/r\/([^/]+)/.exec(u.pathname)?.[1];
	if (!id) throw new Error(`Not a review link: ${url}`);
	const key = u.searchParams.get("key");
	const res = await fetch(
		`${u.origin}/api/r/${id}/agent/threads${key ? `?${new URLSearchParams({ key })}` : ""}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ clientId: "e2e-review-1", text, review: true }),
		},
	);
	if (!res.ok) {
		throw new Error(`Asking answered ${res.status}: ${await res.text()}`);
	}
}

/** The header chip's accessible name for the agent status `tip`. */
export const chipName = (tip: string) =>
	`Review conversation · Your agent: ${tip}`;

const DEFAULT_SCENARIO: AcpScenario = {
	agent: { name: "Fake Agent", version: "9.9.9" },
	answers: [{ text: "ok" }],
};

export const test = base.extend<{
	/** Starts a crb serve with the fake agent and opens the PR on it. */
	agentCrb: (opts?: AgentOptions) => Promise<AgentCrb>;
	/** The fake agent's scenario file (written by the first agentCrb). */
	acpScenario: string;
	/** The fake agent's log. */
	acpLogPath: string;
}>({
	acpScenario: async ({ workdir }, use) => {
		await use(join(workdir, "fake-acp-scenario.json"));
	},
	acpLogPath: async ({ workdir }, use) => {
		await use(join(workdir, "fake-acp.log"));
	},
	agentCrb: async ({ workdir, context, acpLogPath }, use, info) => {
		const servers: Served[] = [];
		// Like startCrb: the setup is the fixture's, not the test's time
		// (untimed), and its boxed steps are the profile's setup phases.
		await use((opts = {}) =>
			untimed(info, async () => {
				const scenario = writeAcpScenario(
					workdir,
					opts.scenario ?? DEFAULT_SCENARIO,
				);
				if (opts.configured !== false) {
					const dir = join(workdir, "config", "carbonless");
					mkdirSync(dir, { recursive: true });
					writeFileSync(
						join(dir, "config.json"),
						JSON.stringify({
							agent: {
								command: "claude-agent-acp",
								args: [],
								env: {},
								leash: "open",
							},
						}),
					);
				}
				const env: NodeJS.ProcessEnv = {
					...crbEnv(workdir),
					...(opts.state ? { XDG_STATE_HOME: join(workdir, opts.state) } : {}),
					...opts.env,
				};
				env.PATH = `${FAKE_ACP_BIN}${delimiter}${env.PATH ?? ""}`;
				env.CRB_FAKE_ACP = scenario;
				env.CRB_FAKE_ACP_LOG = acpLogPath;
				let served = await base.step(
					"setup: crb serve",
					() => startServe(workdir, [], env),
					{ box: true },
				);
				servers.push(served);
				const run = await base.step(
					"setup: crb open",
					() =>
						runCli(
							workdir,
							[`${OWNER_REPO}#${PR_NUMBER}`, ...(opts.args ?? [])],
							env,
						),
					{ box: true },
				);
				const url = run.stdout.trim().split("\n").at(-1) ?? "";
				if (run.code !== 0 || !/^http:\/\//.test(url)) {
					throw new CrbExitError(run.code, `${served.output()}${run.output}`);
				}
				if (opts.spawn ?? opts.configured !== false) {
					await base.step("setup: spawn", () => spawnAgent(url), {
						box: true,
					});
				}
				return {
					url,
					get served() {
						return served;
					},
					stop: async () => {
						await Promise.all(
							context.pages().map((p) => p.goto("about:blank").catch(() => {})),
						);
						await stopChild(served.child);
					},
					start: async () => {
						const { port } = new URL(url);
						served = await startServe(workdir, ["--port", port], env);
						servers.push(served);
					},
				};
			}),
		);
		await Promise.all(
			context.pages().map((p) => p.goto("about:blank").catch(() => {})),
		);
		await base.step(
			"teardown: crb stop",
			() => Promise.all(servers.map((s) => stopChild(s.child))),
			{ box: true },
		);
	},
});

export { expect };

/** Opens Files changed and expands `path`. */
export async function openFile(page: Page, url: string, path: string) {
	await openFiles(page, url);
	const section = fileSection(page, path);
	await section.getByRole("button", { name: "Expand file" }).click();
	await expect(section.getByTestId("diff-line").first()).toBeVisible();
	return section;
}

/** A row by its new number. */
export const row = (section: Locator, n: number) =>
	section.locator(`tr[data-testid="diff-line"][data-new-no="${n}"]`);

export const bar = (page: Page) => page.getByTestId("selection-bar");

/**
 * Selects characters `from`..`to` of new line `n` the way a drag would
 * (new-threads.spec.ts's), once the line's highlighting is in.
 */
export async function selectText(
	page: Page,
	path: string,
	n: number,
	from: number,
	to: number,
) {
	const cell = `[data-path="${path}"] tr[data-new-no="${n}"] > [data-code-cell][data-side="RIGHT"] [data-code]`;
	await page.locator(`${cell} span[style]`).first().waitFor();
	await page.evaluate(
		({ cell, from, to }) => {
			const code = document.querySelector(cell);
			if (!code) throw new Error("no line");
			const at = (col: number): [Node, number] => {
				const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
				let left = col;
				for (let t = walker.nextNode(); t; t = walker.nextNode()) {
					const len = (t as Text).data.length;
					if (left <= len) return [t, left];
					left -= len;
				}
				throw new Error("past the line");
			};
			(document.activeElement as HTMLElement | null)?.blur();
			const pointerType = navigator.maxTouchPoints > 0 ? "touch" : "mouse";
			document.dispatchEvent(
				new PointerEvent("pointerdown", { bubbles: true, pointerType }),
			);
			const range = document.createRange();
			range.setStart(...at(from));
			range.setEnd(...at(to));
			const selection = document.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			document.dispatchEvent(
				new PointerEvent("pointerup", { bubbles: true, pointerType }),
			);
		},
		{ cell, from, to },
	);
}

/**
 * Asks the agent `text` about new line `n`: the line picked by its number
 * (no wait for the highlighting), or characters `span` of it selected.
 */
export async function ask(
	page: Page,
	section: Locator,
	n: number,
	text: string,
	span?: [number, number],
) {
	if (span) {
		await selectText(page, CALC, n, span[0], span[1]);
	} else {
		const number = row(section, n).getByTestId("new");
		// A phone picks by a tap, as a reviewer's finger would.
		if (await page.evaluate(() => navigator.maxTouchPoints > 0)) {
			await number.tap();
		} else await number.click();
		await expect(row(section, n)).toHaveAttribute("data-picked", "true");
	}
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const composer = section.getByTestId("agent-composer");
	const box = composer.getByRole("textbox", { name: "Ask your agent" });
	await expect(box).toBeFocused();
	await box.fill(text);
	await composer.getByTestId("agent-composer-ask").click();
	await expect(composer).toHaveCount(0);
	return section.getByTestId("agent-thread").filter({ hasText: text });
}

/** The header's agent chip. */
export const chip = (page: Page) => page.getByTestId("agent-chip");

/** The review conversation's drawer. */
export const reviewDrawer = (page: Page) =>
	page
		.getByRole("complementary", { name: "Whole review conversation" })
		.or(page.getByRole("dialog", { name: "Whole review conversation" }));

/**
 * Opens the agent modal (setup or status): the chip opens the review
 * conversation's drawer, with the setup over it when no agent is
 * connected; else the drawer's status button opens it.
 */
export async function openAgentModal(page: Page): Promise<void> {
	const c = chip(page);
	// The first status read in: data-state is absent until then. Not
	// aria-expanded (there with the drawer already open, status or not), nor
	// aria-busy (a session reconnecting has it too).
	await expect(c).toHaveAttribute("data-state", /./);
	// Open: its view is set in the same render as the drawer's (never one before the other).
	const modal = page.locator('[data-testid="agent-setup"][data-view]');
	const statusButton = reviewDrawer(page).getByRole("button", {
		name: "Agent status",
	});
	if ((await c.getAttribute("aria-expanded")) === "false") {
		await c.click();
		// No agent connected: the setup comes with the drawer; else the drawer alone.
		await expect(modal.or(statusButton).first()).toBeAttached();
		if ((await modal.count()) > 0) return;
	}
	await statusButton.click();
}

/** The agent modal's setup view (no agent connected): Invite and Spawn. */
export const setupDialog = (page: Page) =>
	page.getByRole("dialog", { name: "Setup Review Agent", exact: true });

/** The agent modal's connected view: the agent's status, Detach. */
export const statusDialog = (page: Page) =>
	page.getByRole("dialog", { name: "Review Agent", exact: true });

/** Whether the fake gh has the PR's first thread resolved (its writes are kept in the scenario). */
export function storedResolved(p: Pr): boolean | undefined {
	const s = JSON.parse(readFileSync(p.scenarioPath, "utf8")) as Scenario;
	const threads = (s.prs[7]?.graphql?.reviewThreads ?? []) as {
		isResolved: boolean;
	}[];
	return threads[0]?.isResolved;
}

/** The fake gh's resolve mutations so far. */
export const resolveWrites = (p: Pr) =>
	(p.ghLog().match(/\bresolveReviewThread\(/g) ?? []).length;

/**
 * `el`'s top from `scroller`'s top edge, read once the page has drawn two
 * frames (a ResizeObserver's pin runs in the frame after a change).
 */
export async function topIn(el: Locator, scroller: Locator): Promise<number> {
	return el.evaluate(
		(e, sc) =>
			new Promise<number>((done) =>
				requestAnimationFrame(() =>
					requestAnimationFrame(() =>
						done(
							e.getBoundingClientRect().top -
								(sc as Element).getBoundingClientRect().top,
						),
					),
				),
			),
		await scroller.elementHandle(),
	);
}

/** Whether `el` lies wholly inside `scroller`'s box (1px either way). */
export async function inBox(el: Locator, scroller: Locator): Promise<boolean> {
	return el.evaluate(
		(e, sc) => {
			const r = e.getBoundingClientRect();
			const b = (sc as Element).getBoundingClientRect();
			return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
		},
		await scroller.elementHandle(),
	);
}

/**
 * Scrolls `scroller` so `el`'s top sits `at` px below its top edge (by
 * scrollBy: right in a reversed box too), as the reader: a wheel up on it
 * first, as only the reader's input lets a pinned box leave its end
 * (useEndPin, CAR-410).
 */
export async function scrollTopTo(
	el: Locator,
	scroller: Locator,
	at: number,
): Promise<void> {
	await el.evaluate(
		(e, [sc, y]) => {
			const s = sc as Element;
			s.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
			s.scrollBy(
				0,
				e.getBoundingClientRect().top -
					s.getBoundingClientRect().top -
					(y as number),
			);
		},
		[await scroller.elementHandle(), at] as const,
	);
}

/**
 * An agent conversation's box follows its end through any scroll that
 * isn't the reader's, and lets go on the reader's own (useEndPin,
 * CAR-410). `scroller` is following its end; `last` is its last message.
 *
 * First, content at the end shrinks and comes back in one task: the
 * browser clamps scrollTop, and the clamp's scroll event comes once the
 * content is back at its height, away from the end. Not the reader's: the
 * box goes back to its end. Then the reader scrolls up (a wheel; a touch
 * drag on a phone): it lets go, and what grows below moves nothing.
 */
/**
 * The pinned `scroller`, at its end, gets a scroll that isn't the
 * reader's: `last` shrinks and comes back in one task, the browser clamps
 * scrollTop, and the clamp's scroll event comes once the content is back
 * at its height, away from the end (CAR-246's stored reply taking the
 * streamed one's place). It goes back to its end (useEndPin, CAR-410).
 * `between` runs after the clamp, before the end is looked for.
 */
export async function expectClampTakenBack(
	scroller: Locator,
	last: Locator,
	between?: () => Promise<void>,
): Promise<void> {
	const clamped = await last.evaluate(
		(m, sc) => {
			const el = sc as HTMLElement;
			const hide = m as HTMLElement;
			hide.style.display = "none";
			// Layout: the shorter content clamps scrollTop.
			void el.scrollTop;
			hide.style.display = "";
			return el.scrollHeight - el.clientHeight - el.scrollTop;
		},
		await scroller.elementHandle(),
	);
	// The clamp left it away from the end, until its scroll event.
	expect(clamped).toBeGreaterThan(20);
	await between?.();
	await expect
		.poll(() =>
			scroller.evaluate(
				(el) => el.scrollHeight - el.clientHeight - el.scrollTop,
			),
		)
		.toBeLessThanOrEqual(1);
}

/**
 * The pinned `scroller` lets go and stays where the reader put it: away
 * from its end, and what grows below moves nothing.
 */
export async function expectLetGo(
	scroller: Locator,
	last: Locator,
	min = 100,
): Promise<void> {
	const gap = () =>
		scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
	await expect.poll(gap).toBeGreaterThan(min);
	// Its scroll settled: what grows below moves nothing.
	const before = await scroller.evaluate(
		(el) =>
			new Promise<number>((done) => {
				// Unmoved over three frames.
				let last = el.scrollTop;
				let still = 0;
				const tick = () => {
					still = el.scrollTop === last ? still + 1 : 0;
					last = el.scrollTop;
					if (still >= 3) done(last);
					else requestAnimationFrame(tick);
				};
				requestAnimationFrame(tick);
			}),
	);
	const after = await last.evaluate(
		(m, sc) =>
			new Promise<{ top: number; gap: number }>((done) => {
				const el = sc as HTMLElement;
				const extra = document.createElement("div");
				extra.style.height = "200px";
				m.parentElement?.append(extra);
				// The pin's ResizeObserver has run by the second frame.
				requestAnimationFrame(() =>
					requestAnimationFrame(() => {
						const at = {
							top: el.scrollTop,
							gap: el.scrollHeight - el.clientHeight - el.scrollTop,
						};
						extra.remove();
						done(at);
					}),
				);
			}),
		await scroller.elementHandle(),
	);
	expect(Math.abs(after.top - before)).toBeLessThanOrEqual(1);
	expect(after.gap).toBeGreaterThan(200);
}

export async function expectFollowsUntilReader(
	page: Page,
	scroller: Locator,
	last: Locator,
	isMobile: boolean,
): Promise<void> {
	const gap = () =>
		scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
	await expect.poll(gap).toBeLessThanOrEqual(1);
	await expectClampTakenBack(scroller, last);

	// The reader's scroll up lets go.
	await scroller.scrollIntoViewIfNeeded();
	const b = await scroller.boundingBox();
	if (!b) throw new Error("no scroller box");
	const x = b.x + b.width / 2;
	const y = b.y + b.height / 2;
	if (isMobile) {
		// A real touch drag, the finger down the box, in steps
		// (Chromium's touch input: it scrolls as a finger does).
		const cdp = await page.context().newCDPSession(page);
		const touch = (type: "touchStart" | "touchMove" | "touchEnd", dy: number) =>
			cdp.send("Input.dispatchTouchEvent", {
				type,
				touchPoints: type === "touchEnd" ? [] : [{ x, y: y + dy }],
			});
		// From the box's top tenth to its bottom tenth: on it all the way.
		const from = b.y + b.height * 0.1 - y;
		const to = b.y + b.height * 0.9 - y;
		await touch("touchStart", from);
		for (let i = 1; i <= 15; i++)
			await touch("touchMove", from + ((to - from) * i) / 15);
		await touch("touchEnd", to);
		await cdp.detach();
	} else {
		await page.mouse.move(x, y);
		await page.mouse.wheel(0, -300);
	}
	await expectLetGo(scroller, last, Math.min(100, b.height / 3));
}
