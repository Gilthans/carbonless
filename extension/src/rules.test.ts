import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prRules } from "./rules";
import {
	FakePageStateMatcher,
	FakeSetIcon,
	fakeChrome,
} from "./testing/fakeChrome";
import { NOT_PR_PAGES, PR_PAGES } from "./testing/prUrls";

const image = { 16: "img16", 32: "img32" } as unknown as Record<
	string,
	ImageData
>;

beforeEach(() => {
	vi.stubGlobal("chrome", fakeChrome());
});
afterEach(() => {
	vi.unstubAllGlobals();
});

/**
 * Chrome's UrlFilter, for the fields the rule uses: the host exactly, the
 * scheme, and an RE2 regex on the URL without query and fragment (a default
 * port dropped). The pattern is plain enough that JS's RegExp reads it the
 * same as RE2 (checked below).
 */
function matches(filter: chrome.events.UrlFilter, url: string): boolean {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return false;
	}
	if (filter.hostEquals !== undefined && u.hostname !== filter.hostEquals)
		return false;
	if (filter.schemes && !filter.schemes.includes(u.protocol.slice(0, -1)))
		return false;
	if (filter.originAndPathMatches !== undefined) {
		const re = new RegExp(filter.originAndPathMatches);
		if (!re.test(`${u.origin}${u.pathname}`)) return false;
	}
	return true;
}

describe("prRules", () => {
	function theRule() {
		const rules = prRules(image);
		expect(rules).toHaveLength(1);
		const rule = rules[0];
		if (!rule) throw new Error("no rule");
		return rule;
	}

	it("sets the highlighted icon from image data on a PR page", () => {
		const rule = theRule();
		expect(rule.actions).toHaveLength(1);
		const action = rule.actions[0] as FakeSetIcon;
		expect(action).toBeInstanceOf(FakeSetIcon);
		expect(action.options).toEqual({ imageData: image });
	});

	it("matches github.com over https by origin and path", () => {
		const rule = theRule();
		expect(rule.conditions).toHaveLength(1);
		const condition = rule.conditions[0] as FakePageStateMatcher;
		expect(condition).toBeInstanceOf(FakePageStateMatcher);
		const filter = condition.options.pageUrl;
		expect(filter?.hostEquals).toBe("github.com");
		expect(filter?.schemes).toEqual(["https"]);
		expect(typeof filter?.originAndPathMatches).toBe("string");
	});

	it("uses only regex syntax RE2 shares with JS (no lookaround, backreferences)", () => {
		const filter = (theRule().conditions[0] as FakePageStateMatcher).options
			.pageUrl;
		expect(filter?.originAndPathMatches).not.toMatch(/\(\?[=!<]|\\[1-9]/);
	});

	describe("accepts and rejects the same pages as prFromUrl (RF3)", () => {
		const filter = () =>
			(theRule().conditions[0] as FakePageStateMatcher).options.pageUrl ?? {};
		it.each(PR_PAGES.map(([url]) => url))("matches %s", (url) => {
			expect(matches(filter(), url)).toBe(true);
		});
		it.each(NOT_PR_PAGES)("doesn't match %s", (url) => {
			expect(matches(filter(), url)).toBe(false);
		});
	});

	it("keeps an id, so rules are replaced rather than piled up", () => {
		expect(theRule().id).toBeTruthy();
	});
});
