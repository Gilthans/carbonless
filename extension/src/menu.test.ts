import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BAD_COLOR,
	BADGE_COLOR,
	badgeFor,
	DEFAULT_TITLE,
	OK_COLOR,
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
	it("is ↑ with Update ready: X while a version waits, whatever the note", () => {
		const up = { text: "↑", title: "Update ready: 1.3.0", color: BADGE_COLOR };
		expect(badgeFor("1.3.0")).toEqual(up);
		expect(badgeFor("1.3.0", "checking")).toEqual(up);
		expect(badgeFor("1.3.0", "error")).toEqual(up);
		expect(badgeFor(null)).toEqual({
			text: "",
			title: DEFAULT_TITLE,
			color: BADGE_COLOR,
		});
	});

	it.each([
		["checking", "…", "Checking for update…", BADGE_COLOR],
		["up_to_date", "✓", "Up to date", OK_COLOR],
		["throttled", "!", "Try again later", BADGE_COLOR],
		["error", "!", "Update failed", BAD_COLOR],
	] as const)("shows the %s note as %s, %s", (note, text, title, color) => {
		expect(badgeFor(null, note)).toEqual({ text, title, color });
	});

	it("is set in its colour and cleared on install", async () => {
		await showBadge("1.3.0");
		expect(fake.badge).toMatchObject({
			text: "↑",
			title: "Update ready: 1.3.0",
			color: BADGE_COLOR,
		});
		await showBadge(null, "up_to_date");
		expect(fake.badge).toMatchObject({ text: "✓", color: OK_COLOR });
		await showBadge(null);
		expect(fake.badge).toMatchObject({ text: "", title: "Open in crb" });
	});
});
