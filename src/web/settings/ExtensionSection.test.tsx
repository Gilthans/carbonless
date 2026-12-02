// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import {
	type BridgeReply,
	type BridgeRequest,
	EXTENSION_ID,
	type ExtensionStatus,
	MSG,
	type UpdateOutcome,
} from "../../shared/extension";
import type { ReleaseNotesFile } from "../../shared/releaseNotes";
import { ExtensionSection, WHATS_NEW_SEEN } from "./ExtensionSection";

const ORIGIN = `chrome-extension://${EXTENSION_ID}`;

const fake = vi.hoisted(() => ({
	kind: "chrome" as "chrome" | "mobile" | "other",
	/** Each ask: what the bridge answers (null: no extension). */
	ask: (async () => null) as (
		req: BridgeRequest,
	) => Promise<BridgeReply | null>,
	asked: [] as BridgeRequest[],
}));

vi.mock("./extensionBridge", async (original) => {
	const real = await original<typeof import("./extensionBridge")>();
	return {
		...real,
		askExtension: (req: BridgeRequest) => {
			fake.asked.push(req);
			return fake.ask(req);
		},
	};
});
vi.mock("./browserKind", () => ({ browserKind: () => fake.kind }));

const DIGEST = "0123456789abcdef";
const STATUS: ExtensionStatus = {
	version: "0.1.0",
	connectedOrigin: true,
	keyDigest: DIGEST,
	waiting: null,
	previous: null,
};

/** The bridge answers `status` with this, `update` with `outcome`. */
function bridge(
	status: ExtensionStatus | null,
	outcome: UpdateOutcome | Promise<UpdateOutcome> = "up_to_date",
) {
	fake.ask = async (req) => {
		if (req.type === "status") {
			return status && { ns: MSG, type: "status", id: req.id, status };
		}
		return { ns: MSG, type: "update", id: req.id, outcome: await outcome };
	};
}

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const note = (version: string, text: string): ReleaseNotesFile => ({
	version,
	date: null,
	notes: [{ id: "CAR-370", kind: "new", prs: [], text }],
	none: [],
});

/** A fake crb: its key's digest, the extension's notes, the connect key. */
function serve(
	opts: {
		digest?: () => string | null | Promise<Response>;
		notes?: () => ReleaseNotesFile[];
		key?: string | null;
	} = {},
) {
	const calls: Array<{ method: string; url: string; init?: RequestInit }> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			calls.push({ method, url, init });
			if (url === "/api/extension/status") {
				const d = opts.digest ? opts.digest() : DIGEST;
				return d instanceof Promise ? d : json(200, { keyDigest: d });
			}
			if (url === "/api/extension/notes")
				return json(200, opts.notes?.() ?? []);
			if (url === "/api/extension/connect" && method === "POST") {
				return json(200, { key: opts.key === undefined ? "K" : opts.key });
			}
			return json(404, {});
		}),
	);
	return calls;
}

function show() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ExtensionSection />
		</QueryClientProvider>,
	);
}

const section = () => screen.getByTestId("settings-browser extension");

beforeEach(() => {
	fake.kind = "chrome";
	fake.asked = [];
	bridge(null);
	localStorage.clear();
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("ExtensionSection", () => {
	it("pending: a spinner with aria-busy, never Install or Connect (RF4)", async () => {
		// Held until released; then this ask and every later one get no answer.
		let released = false;
		let answer: (r: BridgeReply | null) => void = () => {};
		fake.ask = () =>
			released
				? Promise.resolve(null)
				: new Promise((resolve) => {
						answer = (r) => {
							released = true;
							resolve(r);
						};
					});
		serve();
		show();
		await expectLoadingThen({
			loading: () =>
				screen.queryByRole("status", { name: "Asking the extension" }),
			empty: [
				() => screen.queryByTestId("ext-install"),
				() => screen.queryByTestId("ext-connect"),
				() => screen.queryByTestId("ext-not-installed"),
				() => screen.queryByTestId("ext-desktop-only"),
			],
			release: () => answer(null),
			result: () => screen.queryByTestId("ext-install"),
		});
		expect(section()).not.toHaveAttribute("aria-busy");
	});

	it("pending while crb's own digest is held, even once the bridge answered", async () => {
		const held = heldJson();
		bridge(STATUS);
		serve({ digest: () => held.response });
		show();
		await expectLoadingThen({
			loading: () =>
				screen.queryByRole("status", { name: "Asking the extension" }),
			empty: [
				() => screen.queryByTestId("ext-reconnect"),
				() => screen.queryByTestId("ext-connect"),
			],
			release: () => held.release({ keyDigest: DIGEST }),
			result: () => screen.queryByTestId("ext-connected"),
		});
	});

	it("crb's digest failing to load is an error, not Install or Connect", async () => {
		bridge(STATUS);
		serve({ digest: () => Promise.resolve(json(500, { error: "boom" })) });
		show();
		expect(await screen.findByRole("alert")).toHaveTextContent("boom");
		expect(screen.queryByTestId("ext-connected")).toBeNull();
		expect(screen.queryByTestId("ext-connect")).toBeNull();
	});

	it("is a region named by its heading", async () => {
		serve();
		show();
		await screen.findByTestId("ext-not-installed");
		expect(screen.getByRole("region", { name: "Browser extension" })).toBe(
			section(),
		);
	});

	it("asks twice before settling on not installed (a cold extension)", async () => {
		let n = 0;
		fake.ask = async (req) =>
			++n === 1
				? null
				: { ns: MSG, type: "status", id: req.id, status: STATUS };
		serve();
		show();
		expect(await screen.findByTestId("ext-connected")).toBeVisible();
	});

	it("no reply to either ask: not installed", async () => {
		serve();
		show();
		await screen.findByTestId("ext-not-installed");
		expect(fake.asked.filter((r) => r.type === "status")).toHaveLength(2);
	});

	it("no reply: Not installed, and Install opens the store listing in a new tab", async () => {
		serve();
		show();
		expect(await screen.findByTestId("ext-not-installed")).toHaveTextContent(
			"Not installed",
		);
		const install = screen.getByTestId("ext-install");
		expect(install).toHaveTextContent("Install");
		expect(install).toHaveAttribute(
			"href",
			`https://chromewebstore.google.com/detail/${EXTENSION_ID}`,
		);
		expect(install).toHaveAttribute("target", "_blank");
		expect(install.getAttribute("rel")).toContain("noopener");
		expect(install.className).toContain("h-10");
	});

	it("says what the extension does, while asking and in every Chrome state", async () => {
		const about = "Lights up on GitHub PRs; one click opens the PR in crb.";
		const held = heldJson();
		bridge(STATUS);
		serve({ digest: () => held.response });
		show();
		await screen.findByRole("status", { name: "Asking the extension" });
		expect(screen.getByTestId("ext-about")).toHaveTextContent(about);
		held.release({ keyDigest: DIGEST });
		await screen.findByTestId("ext-connected");
		expect(screen.getByTestId("ext-about")).toHaveTextContent(about);
		cleanup();
		bridge(null);
		serve();
		show();
		await screen.findByTestId("ext-install");
		expect(screen.getByTestId("ext-about")).toHaveTextContent(about);
	});

	it("a reply from an extension connected elsewhere: its version and Connect (RF4)", async () => {
		bridge({ ...STATUS, connectedOrigin: false });
		serve();
		show();
		const connect = await screen.findByTestId("ext-connect");
		expect(connect).toHaveTextContent("Connect");
		expect(section()).toHaveTextContent("v0.1.0");
		expect(screen.queryByTestId("ext-connected")).toBeNull();
	});

	it("connected here with this crb's key: ✓ and the version", async () => {
		bridge(STATUS);
		serve();
		show();
		const ok = await screen.findByTestId("ext-connected");
		expect(ok).toHaveTextContent("v0.1.0");
		expect(screen.queryByTestId("ext-connect")).toBeNull();
		expect(screen.queryByTestId("ext-reconnect")).toBeNull();
	});

	it("no key on either side reads as matching (RF1)", async () => {
		bridge({ ...STATUS, keyDigest: null });
		serve({ digest: () => null });
		show();
		expect(await screen.findByTestId("ext-connected")).toBeVisible();
	});

	it("the key changed since Connect: Reconnect, never connected (RF2)", async () => {
		bridge({ ...STATUS, keyDigest: "ffffffffffffffff" });
		serve();
		show();
		expect(await screen.findByTestId("ext-reconnect")).toHaveTextContent(
			"Reconnect",
		);
		expect(screen.queryByTestId("ext-connected")).toBeNull();
	});

	it("the extension holds no key, crb has one: Reconnect (RF2)", async () => {
		bridge({ ...STATUS, keyDigest: null });
		serve();
		show();
		expect(await screen.findByTestId("ext-reconnect")).toBeVisible();
	});

	it("a phone or tablet: Desktop Chrome only, no Install, nothing asked", async () => {
		fake.kind = "mobile";
		serve();
		show();
		const only = await screen.findByTestId("ext-desktop-only");
		expect(
			within(only).getByRole("img", { name: "Desktop Chrome only" }),
		).toBeVisible();
		expect(only).toHaveTextContent("Desktop Chrome only");
		expect(screen.queryByTestId("ext-about")).toBeNull();
		expect(screen.queryByTestId("ext-install")).toBeNull();
		expect(fake.asked).toEqual([]);
	});

	it("Firefox or Safari on a desktop: Chrome only, no Install", async () => {
		fake.kind = "other";
		serve();
		show();
		const only = await screen.findByTestId("ext-desktop-only");
		expect(
			within(only).getByRole("img", { name: "Chrome only" }),
		).toBeVisible();
		expect(only).toHaveTextContent("Chrome only");
		expect(screen.queryByTestId("ext-about")).toBeNull();
		expect(screen.queryByTestId("ext-install")).toBeNull();
		expect(screen.queryByTestId("ext-not-installed")).toBeNull();
		expect(fake.asked).toEqual([]);
	});

	describe("Update", () => {
		it("an update waiting: ↑ X ready and Update, its notes beside it", async () => {
			bridge({ ...STATUS, waiting: "0.2.0" }, "reloading");
			serve({ notes: () => [note("0.2.0", "Open the file. More words.")] });
			show();
			const row = await screen.findByTestId("ext-update");
			expect(row).toHaveTextContent("0.2.0");
			expect(row).toHaveTextContent("ready");
			// Pending is yellow (principle 6), as the toolbar badge: the warn
			// token, never the brand accent.
			const arrow = within(row)
				.getByRole("img", { name: "Update ready" })
				.querySelector("svg");
			expect(arrow).toHaveClass("text-warn");
			expect(arrow).not.toHaveClass("text-accent");
			const notes = await screen.findAllByTestId("release-note");
			expect(notes[0]).toHaveTextContent("Open the file.");
			expect(notes[0]).not.toHaveTextContent("More words.");
		});

		it("Update sends update and shows Updating…, then the new version once it's back", async () => {
			let status: ExtensionStatus | null = { ...STATUS, waiting: "0.2.0" };
			fake.ask = async (req) =>
				req.type === "status"
					? status && { ns: MSG, type: "status", id: req.id, status }
					: { ns: MSG, type: "update", id: req.id, outcome: "reloading" };
			serve();
			show();
			vi.useFakeTimers({ shouldAdvanceTime: true });
			const button = within(await screen.findByTestId("ext-update")).getByRole(
				"button",
				{ name: "Update" },
			);
			fireEvent.click(button);
			expect(
				await screen.findByRole("status", { name: "Updating the extension" }),
			).toBeVisible();
			expect(fake.asked.some((r) => r.type === "update")).toBe(true);
			// Mid-reload no extension answers: still Updating…, never Not installed.
			status = null;
			await act(() => vi.advanceTimersByTimeAsync(3_000));
			expect(
				fake.asked.filter((r) => r.type === "status").length,
			).toBeGreaterThan(1);
			expect(screen.queryByTestId("ext-not-installed")).toBeNull();
			expect(
				screen.getByRole("status", { name: "Updating the extension" }),
			).toBeVisible();
			status = { ...STATUS, version: "0.2.0" };
			await act(() => vi.advanceTimersByTimeAsync(5_000));
			await waitFor(() =>
				expect(screen.getByTestId("ext-connected")).toHaveTextContent("v0.2.0"),
			);
			expect(screen.queryByTestId("ext-update")).toBeNull();
		});

		/** Clicks Update with the bridge answering reloading, then `after` to every status ask. */
		async function updateThen(after: ExtensionStatus | null) {
			let status: ExtensionStatus | null = { ...STATUS, waiting: "0.2.0" };
			fake.ask = async (req) =>
				req.type === "status"
					? status && { ns: MSG, type: "status", id: req.id, status }
					: { ns: MSG, type: "update", id: req.id, outcome: "reloading" };
			serve();
			show();
			vi.useFakeTimers({ shouldAdvanceTime: true });
			fireEvent.click(
				within(await screen.findByTestId("ext-update")).getByRole("button", {
					name: "Update",
				}),
			);
			await screen.findByRole("status", { name: "Updating the extension" });
			status = after;
			for (let i = 0; i < 70; i++) {
				await act(() => vi.advanceTimersByTimeAsync(1_000));
			}
		}

		it("the extension silent through every reload ask: No answer, never Not installed", async () => {
			await updateThen(null);
			await waitFor(() =>
				expect(screen.getByTestId("ext-outcome")).toHaveTextContent(
					"No answer: reload Chrome",
				),
			);
			expect(screen.queryByTestId("ext-not-installed")).toBeNull();
			expect(
				screen.queryByRole("status", { name: "Updating the extension" }),
			).toBeNull();
		});

		it("back on the old version after every reload ask: the update didn't apply", async () => {
			await updateThen({ ...STATUS, waiting: "0.2.0" });
			await waitFor(() =>
				expect(screen.getByTestId("ext-outcome")).toHaveTextContent(
					"Update didn't apply",
				),
			);
			expect(screen.getByTestId("ext-connected")).toHaveTextContent("v0.1.0");
			expect(
				screen.queryByRole("status", { name: "Updating the extension" }),
			).toBeNull();
		});

		it.each([
			["up_to_date", "Up to date"],
			["throttled", "Try again later"],
			["refused", "Update refused"],
			["error", "Update failed"],
		] as const)("Check for update → %s shows %s", async (outcome, text) => {
			bridge(STATUS, outcome);
			serve();
			show();
			const ok = await screen.findByTestId("ext-connected");
			await userEvent.click(
				within(ok).getByRole("button", { name: "Check for update" }),
			);
			expect(await screen.findByTestId("ext-outcome")).toHaveTextContent(text);
			const req = fake.asked.find((r) => r.type === "update");
			expect(req).toMatchObject({ ns: MSG, type: "update" });
		});

		it("no answer to Update reads as failed, not as up to date", async () => {
			fake.ask = async (req) =>
				req.type === "status"
					? { ns: MSG, type: "status", id: req.id, status: STATUS }
					: null;
			serve();
			show();
			const ok = await screen.findByTestId("ext-connected");
			await userEvent.click(
				within(ok).getByRole("button", { name: "Check for update" }),
			);
			const out = await screen.findByTestId("ext-outcome");
			expect(out).not.toHaveTextContent("Up to date");
			expect(out).toHaveTextContent("No answer");
		});

		it("Check for update shows a spinner while the answer is on its way", async () => {
			let answer: (o: UpdateOutcome) => void = () => {};
			bridge(
				STATUS,
				new Promise((r) => {
					answer = r;
				}),
			);
			serve();
			show();
			const ok = await screen.findByTestId("ext-connected");
			await userEvent.click(
				within(ok).getByRole("button", { name: "Check for update" }),
			);
			await expectLoadingThen({
				loading: () =>
					screen.queryByRole("status", { name: "Checking for an update" }),
				empty: [() => screen.queryByText("Up to date")],
				release: () => answer("up_to_date"),
				result: () => screen.queryByTestId("ext-outcome"),
			});
		});

		it("not connected here: no Update or Check (the bridge would refuse)", async () => {
			bridge({ ...STATUS, connectedOrigin: false, waiting: "0.2.0" });
			serve();
			show();
			await screen.findByTestId("ext-connect");
			expect(screen.queryByTestId("ext-update")).toBeNull();
			expect(
				screen.queryByRole("button", { name: "Check for update" }),
			).toBeNull();
		});
	});

	describe("What's new", () => {
		it("after an update: the notes in (previous, version], until dismissed per browser", async () => {
			bridge({ ...STATUS, version: "0.3.0", previous: "0.1.0" });
			serve({
				notes: () => [
					note("0.4.0", "Future."),
					note("0.3.0", "Third. With details."),
					note("0.2.0", "Second."),
					note("0.1.0", "First."),
				],
			});
			show();
			const box = await screen.findByTestId("ext-whats-new");
			await waitFor(() =>
				expect(within(box).getAllByTestId("release-note")).toHaveLength(2),
			);
			expect(box).toHaveTextContent("Third.");
			expect(box).not.toHaveTextContent("With details.");
			expect(box).toHaveTextContent("Second.");
			expect(box).not.toHaveTextContent("First.");
			expect(box).not.toHaveTextContent("Future.");
			await userEvent.click(within(box).getByTestId("release-note-details"));
			expect(box).toHaveTextContent("With details.");
			await userEvent.click(
				within(box).getByRole("button", { name: "Dismiss" }),
			);
			expect(screen.queryByTestId("ext-whats-new")).toBeNull();
			expect(localStorage.getItem(WHATS_NEW_SEEN)).toBe("0.3.0");
			cleanup();
			show();
			await screen.findByTestId("ext-connected");
			expect(screen.queryByTestId("ext-whats-new")).toBeNull();
		});

		it("works with storage that throws", async () => {
			vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
				throw new Error("denied");
			});
			vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
				throw new Error("denied");
			});
			bridge({ ...STATUS, version: "0.2.0", previous: "0.1.0" });
			serve({ notes: () => [note("0.2.0", "Second.")] });
			show();
			const box = await screen.findByTestId("ext-whats-new");
			await userEvent.click(
				within(box).getByRole("button", { name: "Dismiss" }),
			);
			expect(screen.queryByTestId("ext-whats-new")).toBeNull();
		});

		it("the same note in two versions gets distinct keys", async () => {
			const error = vi.spyOn(console, "error");
			bridge({ ...STATUS, version: "0.3.0", previous: "0.1.0" });
			serve({
				notes: () => [note("0.3.0", "Same."), note("0.2.0", "Same.")],
			});
			show();
			const box = await screen.findByTestId("ext-whats-new");
			await waitFor(() =>
				expect(within(box).getAllByTestId("release-note")).toHaveLength(2),
			);
			expect(
				error.mock.calls.some((c) => String(c[0]).includes("same key")),
			).toBe(false);
		});

		it("note text is text, never HTML", async () => {
			bridge({ ...STATUS, version: "0.2.0", previous: "0.1.0" });
			serve({
				notes: () => [
					note("0.2.0", '<img src=x onerror="alert(1)"> <b>Bold</b>'),
				],
			});
			show();
			const box = await screen.findByTestId("ext-whats-new");
			await waitFor(() =>
				expect(box).toHaveTextContent(
					'<img src=x onerror="alert(1)"> <b>Bold</b>',
				),
			);
			expect(box.querySelector("img, b")).toBeNull();
		});

		it("loading notes shows a skeleton, not an empty box", async () => {
			const held = heldJson();
			bridge({ ...STATUS, version: "0.2.0", previous: "0.1.0" });
			serve();
			vi.mocked(fetch).mockImplementation(async (url) =>
				url === "/api/extension/notes"
					? held.response
					: json(200, { keyDigest: DIGEST }),
			);
			show();
			await expectLoadingThen({
				loading: () =>
					screen.queryByRole("status", {
						name: "Loading the extension's notes",
					}),
				empty: [() => screen.queryByText("No notes")],
				release: () => held.release([note("0.2.0", "Second.")]),
				result: () => screen.queryByTestId("release-note"),
			});
		});
	});

	describe("Connect", () => {
		/** A real window for the opened tab (jsdom's MessageEvent wants one). */
		function tab() {
			const f = document.createElement("iframe");
			document.body.append(f);
			const w = f.contentWindow;
			if (!w) throw new Error("no window");
			const post = vi.spyOn(w, "postMessage").mockImplementation(() => {});
			const open = vi.spyOn(window, "open").mockReturnValue(w);
			return { w, post, open };
		}
		const fromTab = (w: Window | null, data: unknown, origin = ORIGIN) =>
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", { data, origin, source: w }),
				);
			});

		it("opens the connect page, sends the key once it's ready, re-asks on connected", async () => {
			bridge({ ...STATUS, connectedOrigin: false });
			const calls = serve({ key: "s3cret" });
			const t = tab();
			show();
			await userEvent.click(await screen.findByTestId("ext-connect"));
			expect(t.open).toHaveBeenCalledWith(`${ORIGIN}/connect.html`, "_blank");
			// Nothing is fetched before the page says it's ready.
			expect(calls.some((c) => c.url === "/api/extension/connect")).toBe(false);
			await fromTab(t.w, { ns: MSG, type: "connect-ready" });
			await waitFor(() =>
				expect(t.post).toHaveBeenCalledWith(
					{ ns: MSG, type: "connect", key: "s3cret" },
					ORIGIN,
				),
			);
			const post = calls.find((c) => c.url === "/api/extension/connect");
			expect(post?.method).toBe("POST");
			expect(new Headers(post?.init?.headers).get("x-crb-extension")).toBe("1");
			bridge(STATUS);
			await fromTab(t.w, { ns: MSG, type: "connected" });
			expect(await screen.findByTestId("ext-connected")).toBeVisible();
		});

		it("ignores connect-ready from another window or origin", async () => {
			bridge({ ...STATUS, connectedOrigin: false });
			const calls = serve();
			const t = tab();
			show();
			await userEvent.click(await screen.findByTestId("ext-connect"));
			await fromTab(window, { ns: MSG, type: "connect-ready" });
			await fromTab(
				t.w,
				{ ns: MSG, type: "connect-ready" },
				"https://evil.example",
			);
			await fromTab(t.w, { ns: "other", type: "connect-ready" });
			await act(() => Promise.resolve());
			expect(calls.some((c) => c.url === "/api/extension/connect")).toBe(false);
			expect(t.post).not.toHaveBeenCalled();
		});

		it.each(["connected", "connect-cancelled"])(
			"ignores a %s from another window or origin",
			async (type) => {
				bridge({ ...STATUS, connectedOrigin: false });
				serve();
				const t = tab();
				show();
				await userEvent.click(await screen.findByTestId("ext-connect"));
				const asks = fake.asked.length;
				await fromTab(window, { ns: MSG, type });
				await fromTab(t.w, { ns: MSG, type }, "https://evil.example");
				await act(() => Promise.resolve());
				expect(fake.asked.length).toBe(asks);
				// The real tab still gets the key: the flow wasn't stopped.
				await fromTab(t.w, { ns: MSG, type: "connect-ready" });
				await waitFor(() => expect(t.post).toHaveBeenCalled());
			},
		);

		it("stops listening once the connect tab was closed (seen on focus)", async () => {
			bridge({ ...STATUS, connectedOrigin: false });
			const calls = serve();
			const t = tab();
			show();
			await userEvent.click(await screen.findByTestId("ext-connect"));
			Object.defineProperty(t.w, "closed", { get: () => true });
			act(() => {
				window.dispatchEvent(new Event("focus"));
			});
			await fromTab(t.w, { ns: MSG, type: "connect-ready" });
			await act(() => Promise.resolve());
			expect(calls.some((c) => c.url === "/api/extension/connect")).toBe(false);
			expect(t.post).not.toHaveBeenCalled();
		});

		it("re-asks the status when the window regains focus", async () => {
			serve();
			show();
			await screen.findByTestId("ext-not-installed");
			bridge({ ...STATUS, connectedOrigin: false });
			act(() => {
				window.dispatchEvent(new Event("focus"));
			});
			expect(await screen.findByTestId("ext-connect")).toBeVisible();
		});

		it("Reconnect runs the same flow", async () => {
			bridge({ ...STATUS, keyDigest: "ffffffffffffffff" });
			serve({ key: "K" });
			const t = tab();
			show();
			await userEvent.click(
				within(await screen.findByTestId("ext-reconnect")).getByRole("button", {
					name: "Reconnect",
				}),
			);
			await fromTab(t.w, { ns: MSG, type: "connect-ready" });
			await waitFor(() =>
				expect(t.post).toHaveBeenCalledWith(
					{ ns: MSG, type: "connect", key: "K" },
					ORIGIN,
				),
			);
		});
	});
});
