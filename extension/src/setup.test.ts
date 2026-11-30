// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountSetup, parsePastedLink } from "./setup";
import { fakeChrome } from "./testing/fakeChrome";

describe("parsePastedLink", () => {
	it("takes the origin and key from the link `crb <pr>` prints", () => {
		expect(
			parsePastedLink("https://host.example:4747/r/01HXYZ?key=abc"),
		).toEqual({ origin: "https://host.example:4747", key: "abc" });
	});

	it("trims whitespace around the paste", () => {
		expect(parsePastedLink("  http://100.64.0.1:4747/?key=a_b-C  \n")).toEqual({
			origin: "http://100.64.0.1:4747",
			key: "a_b-C",
		});
	});

	it("takes a link without a key as a keyless crb (RF1)", () => {
		expect(parsePastedLink("http://127.0.0.1:4747/r/01H")).toEqual({
			origin: "http://127.0.0.1:4747",
			key: null,
		});
	});

	it.each([
		["javascript:alert(1)//?key=a"],
		["javascript://host.example/?key=a"],
		["data:text/html,hi"],
		["file:///etc/passwd?key=a"],
		["ftp://host.example/?key=a"],
		["chrome-extension://abc/setup.html?key=a"],
		["/r/01H?key=abc"],
		["host.example:4747/r/01H?key=abc"],
		["https://user:pw@host.example/?key=a"],
		["https://host.example/?key="],
		["https://host.example/?key=a%20b"],
		["https://host.example/?key=a%0Ab"],
		["https://github.com/acme/widget/pull/7?key=a"],
		["https://gist.github.com/x?key=a"],
		["garbage"],
		[""],
	])("refuses %j", (text) => {
		expect(parsePastedLink(text)).toBeNull();
	});
});

describe("setup page", () => {
	let chromeFake: ReturnType<typeof fakeChrome>;
	beforeEach(() => {
		chromeFake = fakeChrome();
		vi.stubGlobal("chrome", chromeFake);
		document.body.innerHTML = '<main id="setup"></main>';
		mountSetup(document.getElementById("setup") as HTMLElement);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		document.body.innerHTML = "";
	});

	const input = () =>
		document.querySelector<HTMLInputElement>(
			"[data-testid=paste]",
		) as HTMLInputElement;
	const byId = (id: string) =>
		document.querySelector<HTMLElement>(`[data-testid=${id}]`) as HTMLElement;
	function paste(text: string) {
		input().value = text;
		input().dispatchEvent(new Event("input", { bubbles: true }));
	}

	it("says where to connect from", () => {
		expect(document.body.textContent).toContain(
			"Open crb ▸ Settings ▸ Connect",
		);
		expect(byId("confirm").hidden).toBe(true);
	});

	it("asks before saving a pasted link, and saves on Connect", async () => {
		paste("https://host.example:4747/r/01H?key=abc");
		expect(byId("confirm").hidden).toBe(false);
		expect(byId("question").textContent).toBe(
			"Connect to crb at https://host.example:4747?",
		);
		expect(chromeFake.store.crb).toBeUndefined();
		// http and https read differently: the scheme is asked too.
		paste("http://host.example:4747/r/01H?key=abc");
		expect(byId("question").textContent).toBe(
			"Connect to crb at http://host.example:4747?",
		);
		paste("https://host.example:4747/r/01H?key=abc");

		byId("connect").click();
		await vi.waitFor(() =>
			expect(chromeFake.store.crb).toEqual({
				origin: "https://host.example:4747",
				key: "abc",
			}),
		);
		await vi.waitFor(() => expect(byId("done").hidden).toBe(false));
		expect(byId("confirm").hidden).toBe(true);
	});

	it("saves nothing on Cancel", () => {
		paste("https://host.example:4747/r/01H?key=abc");
		byId("cancel").click();
		expect(byId("confirm").hidden).toBe(true);
		expect(chromeFake.store.crb).toBeUndefined();
	});

	it("shows an error for a link it can't use, and no question", () => {
		paste("javascript:alert(1)");
		expect(byId("confirm").hidden).toBe(true);
		expect(byId("error").hidden).toBe(false);
		expect(byId("error").textContent).toBe("✗ Not a crb link");
		paste("");
		expect(byId("error").hidden).toBe(true);
	});

	it("says a GitHub link isn't crb's, and asks nothing", () => {
		paste("https://github.com/acme/widget/pull/7");
		expect(byId("confirm").hidden).toBe(true);
		expect(byId("error").hidden).toBe(false);
		expect(byId("error").textContent).toBe("✗ That's GitHub: paste crb's link");
	});

	it("shows why a save failed, and doesn't say connected", async () => {
		chromeFake.failNextSet = "QUOTA_BYTES quota exceeded";
		paste("https://host.example:4747/r/01H?key=abc");
		byId("connect").click();
		await vi.waitFor(() => expect(byId("error").hidden).toBe(false));
		expect(byId("error").textContent).toBe(
			"✗ Not saved: QUOTA_BYTES quota exceeded",
		);
		expect(byId("done").hidden).toBe(true);
		expect(chromeFake.store.crb).toBeUndefined();
	});

	it("replaces an earlier connection", async () => {
		chromeFake.store.crb = { origin: "https://old.example", key: "old" };
		paste("http://127.0.0.1:4747/");
		byId("connect").click();
		await vi.waitFor(() =>
			expect(chromeFake.store.crb).toEqual({
				origin: "http://127.0.0.1:4747",
				key: null,
			}),
		);
	});
});
