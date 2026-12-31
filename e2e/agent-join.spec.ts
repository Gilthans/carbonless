import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { AGENT_POLL_MS, type AgentStatus } from "../src/shared/agent";
import { acpLog } from "../test/fake-acp/scenario";
import {
	ask,
	CALC,
	chip,
	expect,
	fixture,
	openAgentModal,
	openFile,
	reviewDrawer,
	setupDialog,
	spawnAgent,
	statusDialog,
	test,
} from "./agent-ui";
import { expectNoPageOverflow } from "./files-ui";
import { installClock } from "./fixtures";

/**
 * A session joins a review through crb's /mcp (CAR-81): the request bar on
 * every page of the review, Approve and Deny, the chip showing the joined
 * session, Disconnect's toast with the ACP buddy left off. The session is
 * this test, speaking MCP's JSON-RPC over HTTP (Streamable HTTP, stateless)
 * with the tool names of the plan (reviews, attach, …).
 */

// Its own crb serve: the agent's config, its fake ACP env, the grace gate.
test.use({ crbServer: "own" });

/** The review's /mcp endpoint, with its access key when it has one. */
function mcpUrl(reviewUrl: string): string {
	const u = new URL(reviewUrl);
	const key = u.searchParams.get("key");
	return `${u.origin}/mcp${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** The review's link without its key (as the session would give it). */
const reviewLink = (reviewUrl: string) => {
	const u = new URL(reviewUrl);
	return `${u.origin}${u.pathname}`;
};

/** A JSON-RPC result from a JSON or an SSE (`data: …`) answer. */
async function rpcResult(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!response.ok) throw new Error(`/mcp ${response.status}: ${text}`);
	const json = (response.headers.get("content-type") ?? "").includes(
		"text/event-stream",
	)
		? text
				.split("\n")
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trim())
				.at(-1)
		: text;
	const message = JSON.parse(json ?? "null") as {
		result?: unknown;
		error?: { message: string };
	};
	if (message.error) throw new Error(message.error.message);
	return message.result;
}

/** Calls MCP tool `name` and returns its result as JSON. */
async function callTool(
	url: string,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const post = (body: unknown) =>
		fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(body),
		});
	await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "e2e", version: "0" },
			},
		}),
	);
	const result = (await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	)) as {
		structuredContent?: Record<string, unknown>;
		content?: Array<{ type: string; text?: string }>;
		isError?: boolean;
	};
	if (result.structuredContent) return result.structuredContent;
	const text = result.content?.find((c) => c.type === "text")?.text ?? "{}";
	return JSON.parse(text) as Record<string, unknown>;
}

const SESSION = { name: "carbonless · e2e-branch", machine: "devbox" };

/** The session asks to join: the pending request's id. */
async function attach(reviewUrl: string): Promise<string> {
	return (await asked(reviewUrl)).request;
}

/** The session asks to join: the request's id and its approval wait line. */
async function asked(
	reviewUrl: string,
): Promise<{ request: string; wait: string }> {
	const out = await callTool(mcpUrl(reviewUrl), "attach", {
		review: reviewLink(reviewUrl),
		...SESSION,
		harness: "e2e 1.0",
	});
	expect(out.state).toBe("pending");
	expect(String(out.message)).toContain(reviewLink(reviewUrl));
	return { request: String(out.request), wait: String(out.wait) };
}

/** Approves `request` in the page and collects the approved attach. */
async function approve(page: Page, reviewUrl: string, request: string) {
	await joinBar(page).getByRole("button", { name: "Approve" }).click();
	const out = await callTool(mcpUrl(reviewUrl), "attach", {
		review: reviewLink(reviewUrl),
		...SESSION,
		request,
	});
	expect(out.state).toBe("approved");
	return out as { token: string; watch: string; waiting: number };
}

const hasCurl = (() => {
	try {
		execFileSync("sh", ["-c", "command -v curl"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

/** A running watcher: the session's background command. */
interface Watcher {
	/** Its exit: code and what it printed. */
	done: Promise<{ code: number | null; out: string }>;
	/** Drops it as a lost network would (no line, no exit code of crb's). */
	drop: () => void;
}

/**
 * Runs the watch command `attach` returned, as the session would in the
 * background: the very line under `sh` with the real curl. Without curl
 * on PATH, the same request streamed with fetch.
 */
function startWatcher(watch: string, token: string): Watcher {
	const w = spawnLine(watch, /\/mcp\/watch\//, {
		authorization: `Bearer ${token}`,
	});
	running.add(w);
	return w;
}

/** Runs the approval wait `attach` returned, as startWatcher runs the watcher (no token: it has none). */
function startWait(wait: string): Watcher {
	const w = spawnLine(wait, /\/mcp\/attach-wait\//, {});
	running.add(w);
	return w;
}

/** Every watcher a test started: afterEach kills them, whatever the test did. */
const running = new Set<Watcher>();

/** The spawned agent's prompts after its kickoff (wake-ups, reminders). */
const wakes = (log: string) =>
	acpLog(log).filter(
		(e) =>
			e.method === "session/prompt" &&
			!JSON.stringify(e.params).includes('\\"request\\":'),
	);

test.afterEach(() => {
	for (const w of running) w.drop();
	running.clear();
});

/** Script files written so far (each line gets its own). */
let scripts = 0;

function spawnLine(
	line: string,
	route: RegExp,
	headers: Record<string, string>,
): Watcher {
	if (hasCurl) {
		// The very line, as a script file sh runs (no command line built
		// from crb's answer); its own process group, so a drop takes curl
		// down with sh.
		const script = test.info().outputPath(`line-${++scripts}.sh`);
		writeFileSync(script, `${line}\n`);
		const child: ChildProcess = spawn("sh", [script], {
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		child.stdout?.on("data", (b: Buffer) => {
			out += b.toString();
		});
		const done = new Promise<{ code: number | null; out: string }>((res) =>
			// close, not exit: stdout may still be delivering crb's line at exit.
			child.on("close", (code) => res({ code, out })),
		);
		return {
			done,
			drop: () => {
				if (child.pid && child.exitCode === null) {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {}
				}
			},
		};
	}
	const url = [...line.matchAll(/'(https?:\/\/[^']+)'/g)]
		.map((m) => m[1] as string)
		.find((u) => route.test(u));
	if (!url) throw new Error(`no URL in ${line}`);
	const abort = new AbortController();
	const done = (async () => {
		try {
			const r = await fetch(url, { headers, signal: abort.signal });
			const text = await r.text();
			const line = text.split("\n").find((l) => l.startsWith("carbonless:"));
			return { code: line ? 0 : 1, out: line ? `${line}\n` : "" };
		} catch {
			return { code: null, out: "" };
		}
	})();
	return { done, drop: () => abort.abort() };
}

const joinBar = (page: Page) =>
	page.getByRole("region", { name: "Join request" });

/** Whether `el`'s centre is on top (not covered by the bar). */
const hittable = (el: Locator) =>
	el.evaluate((node) => {
		const r = node.getBoundingClientRect();
		const top = document.elementFromPoint(
			r.left + r.width / 2,
			r.top + r.height / 2,
		);
		return top !== null && node.contains(top);
	});

test("a session asks to join: the bar on every page of the review pushes the header down; Approve shows the session on the chip", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr(fixture);
	const s = await agentCrb();
	await page.goto(s.url);
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	await expect(joinBar(page)).toHaveCount(0);
	const request = await attach(s.url);
	// On Overview…
	const bar = joinBar(page);
	await expect(bar.getByTestId("join-bar-name")).toHaveText(SESSION.name);
	await expect(bar.getByTestId("join-bar-machine")).toHaveText(SESSION.machine);
	// …pushing the header down, its buttons still on top.
	const header = page.locator("[data-app-header]");
	const barBox = await bar.boundingBox();
	const headerBox = await header.boundingBox();
	expect(headerBox?.y ?? 0).toBeGreaterThanOrEqual(
		(barBox?.y ?? 0) + (barBox?.height ?? 0) - 1,
	);
	for (const name of ["Refresh", "Settings"]) {
		expect(
			await hittable(page.getByRole("button", { name, exact: true })),
		).toBe(true);
	}
	for (const name of ["Deny", "Approve"]) {
		const box = await bar.getByRole("button", { name }).boundingBox();
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
		expect(box?.width ?? 0).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);
	// Approve says it replaces the running ACP agent.
	await expect(
		bar.getByRole("button", { name: "Approve" }),
	).toHaveAccessibleDescription("Replaces Fake Agent");
	// …and on Files changed, pinned while scrolled.
	await page.getByRole("link", { name: "Files changed" }).click();
	await expect(bar.getByTestId("join-bar-name")).toHaveText(SESSION.name);
	await page.evaluate(() => window.scrollBy(0, 600));
	await expect.poll(async () => (await bar.boundingBox())?.y ?? -1).toBe(0);
	expect(
		await hittable(page.getByRole("button", { name: "Settings", exact: true })),
	).toBe(true);
	await bar.getByRole("button", { name: "Approve" }).click();
	await expect(bar).toHaveCount(0);
	const approved = await callTool(mcpUrl(s.url), "attach", {
		review: reviewLink(s.url),
		...SESSION,
		request,
	});
	expect(approved.state).toBe("approved");
	expect(typeof approved.token).toBe("string");
	// The chip: the session, with the plug badge.
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	await expect(chip(page).getByTestId("agent-chip-plug")).toBeVisible();
	await expect(chip(page)).toHaveAccessibleName(
		new RegExp(`^Review conversation · Your agent: ${SESSION.name} · `),
	);
	await expectNoPageOverflow(page);
});

test("Detach in the status modal: the toast says it left, the question waits, the ACP buddy stays off", async ({
	page,
	isMobile,
	pr,
	agentCrb,
	acpLogPath,
}) => {
	// The chip's status polls (every AGENT_POLL_MS while off) are reached by
	// moving the page's clock, not waited out: three real 5 s waits put
	// this test past its timeout on a loaded machine.
	await installClock(page);
	await pr(fixture);
	const s = await agentCrb();
	const section = await openFile(page, s.url, CALC);
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	const request = await attach(s.url);
	await joinBar(page).getByRole("button", { name: "Approve" }).click();
	await callTool(mcpUrl(s.url), "attach", {
		review: reviewLink(s.url),
		...SESSION,
		request,
	});
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	// Asked while joined: the session (this test) doesn't answer.
	const card = await ask(page, section, 3, "Why total?");
	await expect(card.getByTestId("agent-waiting")).toBeVisible();
	// A joined session's chip toggles the review conversation's drawer (no
	// popover); Detach is in the status modal.
	await chip(page).click();
	await expect(chip(page)).toHaveAttribute("aria-expanded", "true");
	await expect(statusDialog(page)).toHaveCount(0);
	// Closed again: the chip on a desktop; on a phone the full-screen
	// drawer covers it, so its own Close.
	if (isMobile) {
		await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
	} else await chip(page).click();
	await openAgentModal(page);
	const status = statusDialog(page);
	await expect(status.getByTestId("agent-status-card")).toContainText(
		SESSION.name,
	);
	// Agents spawned so far (the one from setup, replaced by the session).
	const spawns = () =>
		acpLog(acpLogPath).filter((e) => e.method === "spawn").length;
	const spawnedBefore = spawns();
	await status.getByRole("button", { name: "Detach" }).click();
	const toast = page.getByTestId("join-toast");
	await expect(toast).toContainText(`${SESSION.name} left`);
	await expect(chip(page)).toHaveAttribute("data-state", "off");
	await expect(chip(page)).not.toHaveAttribute("data-via", "mcp");
	// Back to the card: the modal (now the setup) closed, then the drawer
	// it was over (the status button opened it), Files changed.
	await page.keyboard.press("Escape");
	await expect(setupDialog(page)).toHaveCount(0);
	await reviewDrawer(page).getByRole("button", { name: "Close" }).click();
	await expect(reviewDrawer(page)).toHaveCount(0);
	await page.getByRole("link", { name: "Files changed" }).click();
	// Two status polls later the ACP buddy is still off (the approved join
	// cleared this review's spawn flag, and Detach doesn't set it): the
	// question waits, no agent was started, and the spawned agent (replaced
	// right after its kickoff) was never woken for it. The polls' answers,
	// not the chip: each poll would start an agent left on.
	for (let i = 0; i < 2; i++) {
		expect((await nextStatusPoll(page)).state).toBe("off");
	}
	await expect(card.getByTestId("agent-waiting")).toBeVisible();
	await expect(chip(page)).toHaveAttribute("data-state", "off");
	expect(spawns()).toBe(spawnedBefore);
	expect(wakes(acpLogPath)).toHaveLength(0);
	// Spawn brings it back, and it answers. With no session joined the chip
	// can't Spawn from the chip, so the Spawn goes through the API.
	await spawnAgent(s.url);
	// The page sees it on a poll once the agent is starting (it then polls
	// every second on its own) or already back to ready (a moved since).
	await expect(async () => {
		expect((await nextStatusPoll(page)).state).not.toBe("off");
	}).toPass({ timeout: 10_000 });
	await expect(card).toHaveAttribute("aria-label", "Agent thread, answered");
});

/** Moves the page's clock to the chip's next status poll; its answer. */
async function nextStatusPoll(page: Page): Promise<AgentStatus> {
	const polled = page.waitForResponse((r) =>
		/\/api\/r\/[^/]+\/agent$/.test(new URL(r.url()).pathname),
	);
	await page.clock.fastForward(AGENT_POLL_MS);
	return (await (await polled).json()) as AgentStatus;
}

test("Deny: the bar goes in every tab of the review, and the session hears denied", async ({
	page,
	context,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	const s = await agentCrb();
	await page.goto(s.url);
	const other = await context.newPage();
	await other.goto(s.url);
	const request = await attach(s.url);
	await expect(joinBar(page)).toBeVisible();
	await expect(joinBar(other)).toBeVisible();
	await joinBar(page).getByRole("button", { name: "Deny" }).click();
	await expect(joinBar(page)).toHaveCount(0);
	// The other tab's next poll.
	await expect(joinBar(other)).toHaveCount(0);
	const out = await callTool(mcpUrl(s.url), "attach", {
		review: reviewLink(s.url),
		...SESSION,
		request,
	});
	expect(out.state).toBe("denied");
	await expect(chip(page)).not.toHaveAttribute("data-via", "mcp");
});

test("the full loop: the watcher wakes the session for a question, its reply lands under its name; a dropped watcher reconnects, goes away, and comes back on the same token", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
}) => {
	// Test-only: the grace window (reconnecting, then away) ends when this
	// file exists (a gate on the test's cue), not after the real minute.
	const gate = test.info().outputPath("grace-gate");
	// Five waits ride on the chip's 5 s status poll (ready, busy, ready,
	// reconnecting, the toast): over the default 30 s on a loaded machine.
	test.setTimeout(60_000);
	await pr(fixture);
	const s = await agentCrb({ env: { CRB_JOIN_GRACE_GATE: gate } });
	const section = await openFile(page, s.url, CALC);
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	const request = await attach(s.url);
	const approved = await approve(page, s.url, request);
	expect(approved.waiting).toBe(0);
	// The session runs the watch line in the background at once, as the
	// instructions say (the grace window runs from the Approve): listening.
	const first = startWatcher(approved.watch, approved.token);
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	// A question asked in the page wakes it: crb's one line, exit 0.
	const card = await ask(page, section, 3, "Why total?");
	const woke = await first.done;
	expect(woke.code).toBe(0);
	expect(woke.out.trim()).toMatch(
		/^carbonless: a question is waiting on [^\n]+#\d+\. Call crb's next tool/,
	);
	expect(woke.out.trim().split("\n")).toHaveLength(1);
	// next hands it the question; reply lands the answer in the card.
	const next = await callTool(mcpUrl(s.url), "next", {
		token: approved.token,
	});
	expect(next.thread).toEqual(expect.any(String));
	expect(JSON.stringify(next.envelope)).toContain("Why total?");
	await expect(chip(page)).toHaveAttribute("data-state", "busy");
	const replied = await callTool(mcpUrl(s.url), "reply", {
		token: approved.token,
		thread: next.thread,
		replyTo: next.replyTo,
		text: "Because the **sum** is needed.",
	});
	expect(replied.ok).toBe(true);
	// It runs the watch line again at once (the grace runs from the reply).
	const second = startWatcher(approved.watch, approved.token);
	await expect(card).toHaveAttribute("aria-label", "Agent thread, answered");
	await expect(card.getByTestId("agent-message-ai")).toHaveText(
		"Because the sum is needed.",
	);
	await expect(card).toContainText(SESSION.name);
	// The spawned agent never answered: it was stopped at the Approve.
	expect(wakes(acpLogPath)).toHaveLength(0);
	// Listening again.
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	// The watcher drops (no line, not crb's doing): reconnecting at once…
	second.drop();
	await expect(chip(page)).toHaveAttribute("data-state", "reconnecting");
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	// …and once the grace window ends (the gate opens), away: still joined,
	// its token still good (CAR-495).
	writeFileSync(gate, "");
	await expect(chip(page)).toHaveAttribute("data-state", "away");
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	await expect(chip(page)).toHaveAccessibleName(
		new RegExp(`Your agent: ${SESSION.name} · away`),
	);
	await expect(page.getByTestId("join-toast")).toHaveCount(0);
	// The session runs its watch line again, same token: listening.
	const third = startWatcher(approved.watch, approved.token);
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	// And it is still woken for a question.
	await ask(page, section, 4, "And this?");
	const woken = await third.done;
	expect(woken.code).toBe(0);
	expect(woken.out).toMatch(/^carbonless: a question is waiting/);
});

/** A restarted crb opens the review again before its status answers: 7 s seen on a loaded machine. */
const REOPENED = { timeout: 30_000 };
/**
 * The watcher connects (sh, curl), then the chip's next 5 s poll says so.
 * Once, on a loaded machine, that poll got no answer for 6.9 s, past the
 * usual 10 s in all; the cause isn't confirmed.
 */
const WATCHED = { timeout: 30_000 };

test("crb restarts while the session answers: the chip is reconnecting until the session's next call, then answering, and its reply lands without a new `next` (CAR-578)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const gate = test.info().outputPath("grace-gate");
	// Two crb starts, and waits on the chip's 5 s status poll.
	test.setTimeout(90_000);
	await pr(fixture);
	const s = await agentCrb({
		spawn: false,
		env: { CRB_JOIN_GRACE_GATE: gate },
	});
	const section = await openFile(page, s.url, CALC);
	const approved = await approve(page, s.url, await attach(s.url));
	const watcher = startWatcher(approved.watch, approved.token);
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	await ask(page, section, 3, "Why total?");
	await watcher.done;
	const next = await callTool(mcpUrl(s.url), "next", { token: approved.token });
	await expect(chip(page)).toHaveAttribute("data-state", "busy");
	await s.stop();
	await s.start();
	await page.goto(s.url);
	// Not heard from since the restart: neither there nor away.
	await expect(chip(page)).toHaveAttribute(
		"data-state",
		"reconnecting",
		REOPENED,
	);
	await expect(chip(page)).toHaveAttribute("aria-busy", "true");
	// The session works on, its watcher closed while it holds the question.
	await callTool(mcpUrl(s.url), "threads", { token: approved.token });
	await expect(chip(page)).toHaveAttribute("data-state", "busy");
	// The grace window's end changes nothing: it is answering.
	writeFileSync(gate, "");
	await page.reload();
	await expect(chip(page)).toHaveAttribute("data-state", "busy");
	const replied = await callTool(mcpUrl(s.url), "reply", {
		token: approved.token,
		thread: next.thread,
		replyTo: next.replyTo,
		text: "The sum is needed.",
	});
	expect(replied.ok).toBe(true);
	// Answered, and no watch run again: away, as without a restart.
	await expect(chip(page)).toHaveAttribute("data-state", "away");
	// Another restart: nothing held, so its watcher finds it listening.
	await s.stop();
	await s.start();
	await page.goto(s.url);
	await expect(chip(page)).toHaveAttribute("data-state", "away", REOPENED);
	startWatcher(approved.watch, approved.token);
	await expect(chip(page)).toHaveAttribute("data-state", "ready", WATCHED);
});

test("crb is down longer than the grace window: the chip is reconnecting, not away, until the session's watcher is back (CAR-578)", async ({
	page,
	pr,
	agentCrb,
	workdir,
}) => {
	test.setTimeout(90_000);
	await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(s.url);
	const approved = await approve(page, s.url, await attach(s.url));
	const watcher = startWatcher(approved.watch, approved.token);
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	// Its next try comes on the test's cue, not the loop's 5 s.
	watcher.drop();
	await s.stop();
	// Five minutes down: its last contact is that old.
	const [file] = globSync(join(workdir, "**/agents/*/joined.json"));
	if (!file) throw new Error("no joined.json");
	const stored = JSON.parse(readFileSync(file, "utf8"));
	stored.seen = new Date(Date.now() - 5 * 60_000).toISOString();
	writeFileSync(file, JSON.stringify(stored));
	await s.start();
	await page.goto(s.url);
	await expect(chip(page)).toHaveAttribute(
		"data-state",
		"reconnecting",
		REOPENED,
	);
	startWatcher(approved.watch, approved.token);
	await expect(chip(page)).toHaveAttribute("data-state", "ready", WATCHED);
});

test("crb restarts and the session never comes back: reconnecting, then away (CAR-578)", async ({
	page,
	pr,
	agentCrb,
}) => {
	const gate = test.info().outputPath("grace-gate");
	test.setTimeout(90_000);
	await pr(fixture);
	const s = await agentCrb({
		spawn: false,
		env: { CRB_JOIN_GRACE_GATE: gate },
	});
	const section = await openFile(page, s.url, CALC);
	const approved = await approve(page, s.url, await attach(s.url));
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	// It took a question, then died with crb down.
	await ask(page, section, 3, "Why total?");
	await callTool(mcpUrl(s.url), "next", { token: approved.token });
	await expect(chip(page)).toHaveAttribute("data-state", "busy");
	await s.stop();
	await s.start();
	await page.goto(s.url);
	await expect(chip(page)).toHaveAttribute(
		"data-state",
		"reconnecting",
		REOPENED,
	);
	writeFileSync(gate, "");
	await expect(chip(page)).toHaveAttribute("data-state", "away");
});

test("the approval wait: run in the background, it ends with one line once the reviewer approves (no token in it); attach then collects the token", async ({
	page,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(s.url);
	const { request, wait } = await asked(s.url);
	expect(wait).toContain(`/mcp/attach-wait/`);
	expect(wait).not.toContain("Authorization");
	const waiter = startWait(wait);
	await expect(joinBar(page)).toBeVisible();
	await joinBar(page).getByRole("button", { name: "Approve" }).click();
	const ended = await waiter.done;
	if (hasCurl) expect(ended.code).toBe(0);
	expect(ended.out.trim().split("\n")).toHaveLength(1);
	expect(ended.out).toMatch(
		new RegExp(
			`^carbonless: the reviewer approved your join to [^\\n]+#\\d+\\. Call attach with request ${request} now\\.\\n$`,
		),
	);
	const out = await callTool(mcpUrl(s.url), "attach", {
		review: reviewLink(s.url),
		...SESSION,
		request,
	});
	expect(out.state).toBe("approved");
	const token = String(out.token);
	expect(ended.out).not.toContain(token.split(".")[1]);
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
});

test("Invite when the session is away: it lost its watch, the rejoin line to send; Revoke & Invite Another Session revokes the token and shows the regular Invite", async ({
	page,
	context,
	pr,
	agentCrb,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	const gate = test.info().outputPath("grace-gate");
	writeFileSync(gate, "");
	await pr(fixture);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const s = await agentCrb({
		spawn: false,
		env: { CRB_JOIN_GRACE_GATE: gate },
	});
	await page.goto(s.url);
	const request = await attach(s.url);
	const approved = await approve(page, s.url, request);
	const watcher = startWatcher(approved.watch, approved.token);
	await expect(chip(page)).toHaveAttribute("data-state", "ready");
	// The watcher is killed (OOM, a crash): with the gate open, away at once.
	watcher.drop();
	await expect(chip(page)).toHaveAttribute("data-state", "away");
	// The chip leads to Invite's away view, over the drawer.
	await chip(page).click();
	const setup = setupDialog(page);
	const away = setup.getByTestId("join-away");
	await expect(away).toBeVisible();
	await expect(setup.getByRole("tab", { name: "Invite" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(away).toContainText(SESSION.name);
	await expect(away.getByTestId("join-away-what")).toHaveText(
		/^Lost its watch · /,
	);
	await expect(setup.getByTestId("join-line")).toHaveCount(0);
	const line = away.getByTestId("rejoin-line");
	await expect(line).toHaveValue(
		new RegExp(
			`^your carbonless watcher for ${reviewLink(s.url).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} stopped: run your watch command again`,
		),
	);
	const text = await line.inputValue();
	expect(text).not.toContain(approved.token.split(".")[1]);
	expect(text).not.toMatch(/key=/);
	await away.getByRole("button", { name: "Copy rejoin line" }).click();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
	await expectNoPageOverflow(page);
	// Revoke & Invite Another Session: the token revoked, the regular Invite.
	await away
		.getByRole("button", { name: "Revoke & Invite Another Session" })
		.click();
	await expect(setup.getByTestId("join-line")).toBeVisible();
	await expect(setup.getByTestId("join-request-none")).toBeVisible();
	await expect(setup.getByTestId("join-away")).toHaveCount(0);
	await expect(chip(page)).not.toHaveAttribute("data-via", "mcp");
	// Its token is refused now: the watcher gets 410 (exit 3), a tool call fails.
	const late = startWatcher(approved.watch, approved.token);
	if (hasCurl) expect((await late.done).code).toBe(3);
	await expect(
		callTool(mcpUrl(s.url), "next", { token: approved.token }),
	).resolves.toMatchObject({ error: "unknown-token" });
});

test("a join request shows in step 3 and in the bar; Approve in the modal connects; Detach goes back to setup", async ({
	page,
	pr,
	agentCrb,
	acpLogPath,
	isMobile,
}) => {
	if (isMobile) await page.setViewportSize({ width: 360, height: 780 });
	await pr(fixture);
	// Configured, never spawned: no agent in the review.
	const s = await agentCrb({ spawn: false });
	await page.goto(s.url);
	await expect(chip(page)).toHaveAttribute("data-state", "off");
	await openAgentModal(page);
	const setup = setupDialog(page);
	await expect(setup.getByRole("tab", { name: "Invite" })).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(setup.getByTestId("join-request-none")).toBeVisible();
	const request = await attach(s.url);
	// Step 3 shows who asks, and so does the bar behind the modal.
	const card = setup.getByTestId("join-request-card");
	await expect(card).toContainText(SESSION.name);
	await expect(card).toContainText(`e2e 1.0 · ${SESSION.machine}`);
	await expect(setup.getByTestId("join-request-none")).toHaveCount(0);
	await expect(joinBar(page).getByTestId("join-bar-name")).toHaveText(
		SESSION.name,
	);
	for (const name of ["Decline", "Approve"]) {
		const box = await card.getByRole("button", { name }).boundingBox();
		expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
	}
	await expectNoPageOverflow(page);
	await card.getByRole("button", { name: "Approve" }).click();
	// Connected: the modal shows the session, the bar is gone.
	const status = statusDialog(page);
	const facts = status.getByTestId("agent-status-card");
	await expect(facts).toContainText("Invited · MCP");
	await expect(facts).toContainText(SESSION.name);
	await expect(facts).toContainText(`${SESSION.machine} · e2e 1.0`);
	await expect(joinBar(page)).toHaveCount(0);
	// Stop current can't reach a session's turn.
	await expect(
		status.getByRole("button", { name: "Stop current" }),
	).toHaveAttribute("aria-disabled", "true");
	await expectNoPageOverflow(page);
	const approved = await callTool(mcpUrl(s.url), "attach", {
		review: reviewLink(s.url),
		...SESSION,
		request,
	});
	expect(approved.state).toBe("approved");
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	// Detach: the session leaves, the setup shows again, no ACP agent started.
	await status.getByRole("button", { name: "Detach" }).click();
	await expect(setupDialog(page)).toBeVisible();
	await expect(
		setupDialog(page).getByTestId("join-request-none"),
	).toBeVisible();
	await expect(chip(page)).not.toHaveAttribute("data-via", "mcp");
	await expect(chip(page)).toHaveAttribute("data-state", "off");
	expect(acpLog(acpLogPath).filter((e) => e.method === "spawn")).toHaveLength(
		0,
	);
});

test("once a join is approved, Invite's one-time setup is folded (after a reload too) and opens on a click; Spawn's stays open", async ({
	page,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(s.url);
	await openAgentModal(page);
	const setup = setupDialog(page);
	const fold = setup.getByRole("button", { name: /^One-time setup/ });
	// Never approved here: step 1 open, no fold.
	await expect(setup.getByTestId("join-setup-line")).toBeVisible();
	await expect(fold).toHaveCount(0);
	const request = await attach(s.url);
	await setup
		.getByTestId("join-request-card")
		.getByRole("button", { name: "Approve" })
		.click();
	const approved = await callTool(mcpUrl(s.url), "attach", {
		review: reviewLink(s.url),
		...SESSION,
		request,
	});
	expect(approved.state).toBe("approved");
	await expect(chip(page)).toHaveAttribute("data-via", "mcp");
	// Detach: back to the setup, now with step 1 folded.
	await statusDialog(page).getByRole("button", { name: "Detach" }).click();
	await expect(setupDialog(page)).toBeVisible();
	await expect(fold).toHaveAttribute("aria-expanded", "false");
	await page.reload();
	await expect(chip(page)).toHaveAttribute("data-state", "off");
	await openAgentModal(page);
	await expect(fold).toHaveAttribute("aria-expanded", "false");
	await expect(setup.getByTestId("join-setup-line")).toHaveCount(0);
	await expect(setup.getByRole("button", { name: "Codex" })).toHaveCount(0);
	const box = await fold.boundingBox();
	expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
	await fold.click();
	await expect(fold).toHaveAttribute("aria-expanded", "true");
	await expect(setup.getByTestId("join-setup-line")).toBeVisible();
	await expect(setup.getByRole("button", { name: "Codex" })).toBeVisible();
	// Spawn's step 1: its own state, still open.
	await setup.getByRole("tab", { name: "Spawn" }).click();
	await expect(
		setup.getByRole("radiogroup", { name: "Harness" }),
	).toBeVisible();
	await expect(fold).toHaveCount(0);
});

test("Decline in step 3: the bar goes, and the session hears denied", async ({
	page,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(s.url);
	await openAgentModal(page);
	const setup = setupDialog(page);
	await expect(setup.getByTestId("join-request-none")).toBeVisible();
	const request = await attach(s.url);
	const card = setup.getByTestId("join-request-card");
	await expect(card).toContainText(SESSION.name);
	await expect(joinBar(page)).toBeVisible();
	await card.getByRole("button", { name: "Decline" }).click();
	await expect(setup.getByTestId("join-request-none")).toBeVisible();
	await expect(joinBar(page)).toHaveCount(0);
	const out = await callTool(mcpUrl(s.url), "attach", {
		review: reviewLink(s.url),
		...SESSION,
		request,
	});
	expect(out.state).toBe("denied");
	await expect(setupDialog(page)).toBeVisible();
	await expect(chip(page)).not.toHaveAttribute("data-via", "mcp");
});

test("Approve from the bar in another tab: the open modal's step 3 moves on to the session", async ({
	page,
	context,
	pr,
	agentCrb,
}) => {
	await pr(fixture);
	const s = await agentCrb({ spawn: false });
	await page.goto(s.url);
	await openAgentModal(page);
	const setup = setupDialog(page);
	await expect(setup.getByTestId("join-request-none")).toBeVisible();
	const other = await context.newPage();
	await other.goto(s.url);
	const request = await attach(s.url);
	await expect(setup.getByTestId("join-request-card")).toContainText(
		SESSION.name,
	);
	await approve(other, s.url, request);
	await expect(joinBar(other)).toHaveCount(0);
	// The modal's next status poll: the session, connected.
	await expect(
		statusDialog(page).getByTestId("agent-status-card"),
	).toContainText("Invited · MCP");
	await expect(joinBar(page)).toHaveCount(0);
});
