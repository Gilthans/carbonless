import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BADGE_COLOR, badgeFor, DEFAULT_TITLE, showBadge } from "./badge";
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
	it("reads Check for update, or Update now (X) while one waits", () => {
		expect(menuTitle(null)).toBe("Check for update");
		expect(menuTitle("1.3.0")).toBe("Update now (1.3.0)");
	});

	it("is one item on the icon's menu, relabelled in place", async () => {
		await showMenu(null);
		await showMenu("1.3.0");
		expect([...fake.menus.keys()]).toEqual([MENU_ID]);
		expect(fake.menus.get(MENU_ID)).toMatchObject({
			title: "Update now (1.3.0)",
			contexts: ["action"],
		});
		await showMenu(null);
		expect(fake.menus.get(MENU_ID)?.title).toBe("Check for update");
	});
});

describe("the badge", () => {
	it("is ↑ with Update ready: X while a version waits", () => {
		expect(badgeFor("1.3.0")).toEqual({
			text: "↑",
			title: "Update ready: 1.3.0",
		});
		expect(badgeFor(null)).toEqual({ text: "", title: DEFAULT_TITLE });
	});

	it("is set in the pending (warn) colour and cleared on install", async () => {
		await showBadge("1.3.0");
		expect(fake.badge).toMatchObject({
			text: "↑",
			title: "Update ready: 1.3.0",
			color: BADGE_COLOR,
		});
		await showBadge(null);
		expect(fake.badge).toMatchObject({ text: "", title: "Open in crb" });
	});
});
