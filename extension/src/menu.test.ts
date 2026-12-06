import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BADGE_COLOR,
	BADGE_TEXT_COLOR,
	badgeFor,
	DEFAULT_TITLE,
	showBadge,
} from "./badge";
import { MENU_ID, menuTitle, showMenu } from "./menu";
import { fakeChrome } from "./testing/fakeChrome";

let fake: ReturnType<typeof fakeChrome>;
beforeEach(() => {
	fake = fakeChrome();
	vi.stubGlobal("chrome", fake);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

describe("the right-click item", () => {
	it("reads Check for update, Checking… while it runs, or Update now (X) while one waits", () => {
		expect(menuTitle(null)).toBe("Check for update");
		expect(menuTitle(null, "checking")).toBe("Checking…");
		expect(menuTitle(null, "up_to_date")).toBe("Check for update");
		expect(menuTitle("1.3.0")).toBe("Update now (1.3.0)");
		expect(menuTitle("1.3.0", "checking")).toBe("Update now (1.3.0)");
	});

	it("is created once, then relabelled in place", async () => {
		await showMenu(null);
		await showMenu("1.3.0");
		await showMenu(null, "checking");
		expect([...fake.menus.keys()]).toEqual([MENU_ID]);
		expect(fake.menus.get(MENU_ID)).toMatchObject({
			title: "Checking…",
			contexts: ["action"],
		});
		expect(
			fake.calls.filter(([n]) => n === "contextMenus.create"),
		).toHaveLength(1);
		expect(fake.calls.map(([n]) => n)).not.toContain("contextMenus.removeAll");
	});

	it("takes over an item that outlived the worker", async () => {
		fake.menus.set(MENU_ID, {
			id: MENU_ID,
			title: "Check for update",
			contexts: ["action"],
		});
		await showMenu("1.3.0");
		expect(fake.menus.get(MENU_ID)?.title).toBe("Update now (1.3.0)");
		expect(fake.calls.map(([n]) => n)).not.toContain("contextMenus.create");
	});
});

describe("the badge", () => {
	const none = { kind: "none" } as const;
	const NOW = Date.parse("2026-12-03T10:00:00Z");

	it("prefixes Update ready: X to the turn's title while a version waits", () => {
		expect(badgeFor(none, "1.3.0", null, NOW)).toEqual({
			text: "",
			title: "Update ready: 1.3.0 · Open in crb",
		});
		expect(badgeFor(none, null, null, NOW)).toEqual({
			text: "",
			title: DEFAULT_TITLE,
		});
	});

	it("shows the turn's count as the text, whatever waits or the note", () => {
		const turn = {
			kind: "ok",
			answer: {
				mine: 2,
				others: 5,
				pending: false,
				asOf: new Date(NOW).toISOString(),
				failed: 0,
				gh: "ok",
			},
		} as const;
		expect(badgeFor(turn, "1.3.0", "checking", NOW)).toEqual({
			text: "7",
			title: "Update ready: 1.3.0 · Checking for update…",
		});
		expect(badgeFor(turn, null, null, NOW)).toEqual({
			text: "7",
			title: "Your turn: 2 of yours, 5 to review",
		});
	});

	it.each([
		["checking", "Checking for update…"],
		["up_to_date", "Up to date"],
		["throttled", "Try again later"],
		["error", "Update failed"],
	] as const)("titles the %s note %s, with no badge text", (note, title) => {
		expect(badgeFor(none, null, note, NOW)).toEqual({ text: "", title });
	});

	it("is set in crb's colours and cleared on install", async () => {
		await showBadge(none, "1.3.0");
		expect(fake.badge).toMatchObject({
			text: "",
			title: "Update ready: 1.3.0 · Open in crb",
			color: BADGE_COLOR,
			textColor: BADGE_TEXT_COLOR,
		});
		await showBadge(none, null, "up_to_date");
		expect(fake.badge).toMatchObject({ text: "", title: "Up to date" });
		await showBadge(none, null);
		expect(fake.badge).toMatchObject({ text: "", title: "Open in crb" });
	});
});
