import { describe, expect, it } from "vitest";
import { prFromUrl } from "./pr";
import { NOT_PR_PAGES, PR_PAGES } from "./testing/prUrls";

describe("prFromUrl", () => {
	it.each(PR_PAGES)("%s is a PR page", (url, pr) => {
		expect(prFromUrl(url)).toEqual(pr);
	});

	it.each(NOT_PR_PAGES)("%s is not a PR page", (url) => {
		expect(prFromUrl(url)).toBeNull();
	});

	it("refuses a number past the safe integer range", () => {
		expect(
			prFromUrl("https://github.com/acme/widget/pull/99999999999999999999"),
		).toBeNull();
	});
});
