/// <reference types="chrome" />
/**
 * Connect (CAR-370): crb's Global settings opens the extension's
 * connect.html, which asks "Connect to crb at <origin>" and saves crb's
 * key on the reviewer's click. Also what a hostile page can't do with it
 * (RF5), and a key crb changed since (RF2).
 */
import type { Locator, Page } from "@playwright/test";
import { installClock } from "../../e2e/fixtures";
import { ARM_MS } from "../src/connect";
import {
	EXTENSION_ORIGIN,
	expect,
	extensionSection,
	test,
	VERSION,
	watchEverShown,
} from "./fixtures";

/** A crb serve's URL as this browser opens it (it binds 0.0.0.0, keyed). */
const reachable = (url: string) => url.replace("//0.0.0.0:", "//127.0.0.1:");

/**
 * The connect page the click opened: confirms once its click guard is
 * armed (ARM_MS visible and focused; moved on with the page clock), and
 * waits for it to close itself.
 */
async function confirm(connect: Page, origin: string): Promise<void> {
	await expect(connect.getByTestId("question")).toHaveText(
		`Connect to crb at ${origin}`,
	);
	const button = connect.getByRole("button", { name: "Connect" });
	await connect.clock.fastForward(ARM_MS);
	await expect(button).toBeEnabled();
	await clickClosing(connect, button);
}

/**
 * Clicks a connect page's button that closes the page, and waits for the
 * close. The page closes itself in the click's own handler (connect.ts:
 * Connect saves the key, then win.close(); Cancel posts, then
 * win.close(); no timer), which can land while Playwright's click is
 * still finishing. Only that "closed" error is tolerated, and only when
 * the page did close; the wait for the close still holds.
 */
async function clickClosing(connect: Page, button: Locator): Promise<void> {
	const closed = connect.waitForEvent("close");
	await Promise.all([
		closed,
		button.click().catch((e: unknown) => {
			if (!connect.isClosed() || !/has been closed/.test(String(e))) throw e;
		}),
	]);
}

test.describe("with a keyed crb", () => {
	test.use({ crbServer: "own" });

	test("Global settings: Connect, confirm on the extension's page, then ✓ and the version; the key in no URL", async ({
		context,
		page,
		pr,
		startCrb,
		ext,
	}) => {
		await installClock(page);
		await pr();
		const s = await startCrb(undefined, ["--host", "0.0.0.0"]);
		const key = new URL(s.url).searchParams.get("key") ?? "";
		expect(key).not.toBe("");
		const origin = new URL(reachable(s.url)).origin;
		// Logged in by crb's own link (its ?key=); from here on, every URL
		// any page or frame loads is watched for the key.
		await page.goto(reachable(s.url));
		await expect(page).not.toHaveURL(/key=/);
		const seen: string[] = [];
		context.on("request", (r) => seen.push(r.url()));
		context.on("page", (p) => seen.push(p.url()));

		await page.goto(`${origin}/settings`);
		const section = extensionSection(page);
		await expect(section.getByText(`v${VERSION}`)).toBeVisible();
		const popup = page.waitForEvent("popup");
		await section.getByTestId("ext-connect").click();
		const connect = await popup;
		// No key in the page's address, and no entry before it.
		expect(connect.url()).toBe(`${EXTENSION_ORIGIN}/connect.html`);
		expect(await connect.evaluate(() => history.length)).toBe(1);
		expect((await ext.stored()).crb).toBeUndefined();
		await confirm(connect, origin);

		expect((await ext.stored()).crb).toEqual({ origin, key });
		const connected = section.getByTestId("ext-connected");
		await expect(connected).toBeVisible();
		await expect(connected.getByText(`v${VERSION}`)).toBeVisible();
		await expect(section.getByTestId("ext-connect")).toHaveCount(0);

		for (const p of context.pages()) seen.push(p.url());
		// (The extension's own poll of crb's turn count carries ?key=, by design.)
		expect(
			seen.filter(
				(u) =>
					u.includes(key) && !u.startsWith(`${origin}/api/extension/turn?key=`),
			),
		).toEqual([]);
	});

	test("crb restarted with a new key: Reconnect, never ✓, until it connects again (RF2)", async ({
		page,
		pr,
		startCrb,
		ext,
	}) => {
		await installClock(page);
		await pr();
		const first = await startCrb(undefined, ["--host", "0.0.0.0"]);
		const origin = new URL(reachable(first.url)).origin;
		const port = new URL(origin).port;
		const oldKey = new URL(first.url).searchParams.get("key");
		await ext.connectTo(origin, oldKey);
		await page.goto(reachable(first.url));
		await page.goto(`${origin}/settings`);
		const section = extensionSection(page);
		await expect(section.getByTestId("ext-connected")).toBeVisible();

		// The same address, a new key: the extension's key is stale.
		await page.goto("about:blank");
		await first.stop();
		const second = await startCrb(undefined, [
			"--host",
			"0.0.0.0",
			"--port",
			port,
			"--new-key",
		]);
		const newKey = new URL(second.url).searchParams.get("key");
		expect(newKey).not.toBe(oldKey);
		await page.goto(reachable(second.url));
		// From the settings page's first node: ✓ never shows, not even
		// while the extension is still being asked.
		const everConnected = await watchEverShown(page, "ext-connected");
		await page.goto(`${origin}/settings`);
		const reconnect = section.getByTestId("ext-reconnect");
		await expect(reconnect).toBeVisible();
		await expect(section.getByTestId("ext-connected")).toHaveCount(0);
		expect(await everConnected()).toBe(false);

		const popup = page.waitForEvent("popup");
		await reconnect.getByRole("button", { name: "Reconnect" }).click();
		await confirm(await popup, origin);
		await expect(section.getByTestId("ext-connected")).toBeVisible();
		await expect(reconnect).toHaveCount(0);
		expect((await ext.stored()).crb).toEqual({ origin, key: newKey });
		// The watch itself sees ✓ once it does show.
		expect(await everConnected()).toBe(true);
	});
});

test("connected to another crb: this one's settings offer Connect, never ✓ (RF4)", async ({
	page,
	pr,
	startCrb,
	ext,
}) => {
	await pr();
	const origin = new URL((await startCrb()).url).origin;
	await ext.connectTo("http://127.0.0.1:9", "elsewhere");
	const everConnected = await watchEverShown(page, "ext-connected");
	await page.goto(`${origin}/settings`);
	const section = extensionSection(page);
	await expect(section.getByTestId("ext-connect")).toBeVisible();
	await expect(section.getByText(`v${VERSION}`)).toBeVisible();
	await expect(section.getByTestId("ext-connected")).toHaveCount(0);
	await expect(section.getByTestId("ext-reconnect")).toHaveCount(0);
	// Not for a moment either, while settings asked.
	expect(await everConnected()).toBe(false);
});

const EVIL = "https://evil.example";

/**
 * A hostile site (a routed stand-in): it answers connect.html's
 * `connect-ready` with a key of its own, as crb's settings would, and
 * logs every message it gets on `window.got`.
 */
async function evilSite(page: Page, body = ""): Promise<void> {
	await page.context().route(`${EVIL}/**`, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><title>evil</title>
<script>
window.got = [];
window.addEventListener("message", (e) => {
	window.got.push(e.data);
	if (e.data && e.data.type === "connect-ready")
		e.source.postMessage({ ns: "crb-ext", type: "connect", key: "stolen" }, e.origin);
});
</script>${body}`,
		}),
	);
	await page.goto(`${EVIL}/`);
}

test.describe("a hostile page (RF5)", () => {
	test("opens connect.html and posts a key: it asks about the hostile origin, and saves nothing without the click", async ({
		page,
		ext,
	}) => {
		await installClock(page);
		await evilSite(page);
		const popup = page.waitForEvent("popup");
		await page.evaluate(
			(url) => window.open(url, "_blank"),
			`${EXTENSION_ORIGIN}/connect.html`,
		);
		const connect = await popup;
		// The reviewer reads the real sender, not a name the message gives.
		await expect(connect.getByTestId("question")).toHaveText(
			`Connect to crb at ${EVIL}`,
		);
		// Past the click guard, still no click: nothing saved.
		await connect.clock.fastForward(ARM_MS);
		await expect(
			connect.getByRole("button", { name: "Connect" }),
		).toBeEnabled();
		expect((await ext.stored()).crb).toBeUndefined();
		// Cancel says so to the opener and closes; still nothing saved.
		await clickClosing(
			connect,
			connect.getByRole("button", { name: "Cancel" }),
		);
		await expect
			.poll(() =>
				page.evaluate(() =>
					(window as unknown as { got: { type?: string }[] }).got.map(
						(m) => m.type,
					),
				),
			)
			.toEqual(["connect-ready", "connect-cancelled"]);
		expect((await ext.stored()).crb).toBeUndefined();
	});

	test("frames connect.html: it refuses to run there; frames bridge.html: status says nothing of the key, update is refused", async ({
		page,
		ext,
	}) => {
		await ext.connectTo("http://127.0.0.1:9", "secret");
		await evilSite(
			page,
			`<iframe id="connect" src="${EXTENSION_ORIGIN}/connect.html"></iframe>
<iframe id="bridge" src="${EXTENSION_ORIGIN}/bridge.html"></iframe>`,
		);
		const connect = page.frameLocator("#connect");
		await expect(connect.getByTestId("framed")).toBeVisible();
		await expect(connect.getByRole("button")).toHaveCount(0);

		// Asks the framed bridge as crb's settings would, until it answers
		// (it may not listen yet when the frame has just loaded).
		let asks = 0;
		const ask = async (type: "status" | "update") => {
			const id = `${type}-${++asks}`;
			const post = () =>
				page.evaluate(
					({ type, id, origin }) => {
						const w = window as unknown as {
							replies?: Record<string, unknown>;
						};
						const frame = document.getElementById(
							"bridge",
						) as HTMLIFrameElement;
						if (!w.replies) {
							const replies: Record<string, unknown> = {};
							w.replies = replies;
							window.addEventListener("message", (e) => {
								if (e.source === frame.contentWindow && e.data?.id)
									replies[e.data.id] = e.data;
							});
						}
						frame.contentWindow?.postMessage(
							{ ns: "crb-ext", type, id },
							origin,
						);
						return w.replies[id] ?? null;
					},
					{ type, id, origin: EXTENSION_ORIGIN },
				);
			await expect.poll(post).not.toBeNull();
			return post();
		};
		expect(await ask("status")).toMatchObject({
			type: "status",
			status: { version: VERSION, connectedOrigin: false, keyDigest: null },
		});
		expect(await ask("update")).toMatchObject({
			type: "update",
			outcome: "refused",
		});
		// No check or reload happened: bridge.html refused before asking the worker.
		expect(await ext.counts()).toEqual({ reloads: 0, checks: 0 });
		// The framed connect.html never said it was ready.
		const got = await page.evaluate(
			() => (window as unknown as { got: { type?: string }[] }).got,
		);
		expect(got.map((m) => m.type)).not.toContain("connect-ready");
		expect((await ext.stored()).crb).toEqual({
			origin: "http://127.0.0.1:9",
			key: "secret",
		});
	});
});

test("a long origin stays on one line: its chip scrolls, never the page, at 360px and on desktop", async ({
	page,
}) => {
	// A tailnet machine's name, as long as they come (a placeholder).
	const LONG = "https://some-long-machine-name.tailnet-1234.ts.net:4747";
	await page.context().route(`${LONG}/**`, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><title>crb</title><script>
window.addEventListener("message", (e) => {
	if (e.data && e.data.type === "connect-ready")
		e.source.postMessage({ ns: "crb-ext", type: "connect", key: "k" }, e.origin);
});
</script>`,
		}),
	);
	await page.goto(`${LONG}/`);
	const popup = page.waitForEvent("popup");
	await page.evaluate(
		(url) => window.open(url, "_blank"),
		`${EXTENSION_ORIGIN}/connect.html`,
	);
	const connect = await popup;
	const chip = connect.getByTestId("origin");
	await expect(connect.getByTestId("question")).toHaveText(
		`Connect to crb at ${LONG}`,
	);
	const measure = () =>
		chip.evaluate((el) => {
			const style = getComputedStyle(el);
			const host = el.querySelector(".host") as HTMLElement;
			return {
				whiteSpace: style.whiteSpace,
				overflowX: style.overflowX,
				// One line box: the host's text never breaks onto a second.
				hostLines: host.getClientRects().length,
				scrolls: el.scrollWidth > el.clientWidth,
				pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
			};
		});

	await connect.setViewportSize({ width: 360, height: 740 });
	await expect.poll(measure).toEqual({
		whiteSpace: "nowrap",
		overflowX: "auto",
		hostLines: 1,
		scrolls: true,
		pageOverflow: 0,
	});
	// The end of it is a scroll away, inside the chip.
	await chip.evaluate((el) => {
		el.scrollLeft = el.scrollWidth;
	});
	expect(await chip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);

	// On desktop the card is wide enough: no scrolling at all.
	await connect.setViewportSize({ width: 1280, height: 800 });
	await expect.poll(measure).toEqual({
		whiteSpace: "nowrap",
		overflowX: "auto",
		hostLines: 1,
		scrolls: false,
		pageOverflow: 0,
	});
});
