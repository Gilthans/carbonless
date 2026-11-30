// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { viewBarOver } from "./viewBar";

describe("viewBarOver", () => {
	it.each([
		["a file's section", "data-file-index"],
		["a since-view gone file's section (CAR-269)", "data-gone-file"],
	])("finds the bar over a line in %s", (_, attr) => {
		document.body.innerHTML = `<section ${attr}="x"><header></header><div><div data-view-bar></div><table><tr data-testid="diff-line"></tr></table></div></section>`;
		const line = document.querySelector("[data-testid=diff-line]") as Element;
		expect(viewBarOver(line)).toBe(document.querySelector("[data-view-bar]"));
	});

	it("none over the file's header (outside what the bar pins over)", () => {
		document.body.innerHTML = `<section data-gone-file="x"><header></header><div><div data-view-bar></div></div></section>`;
		const header = document.querySelector("header") as Element;
		expect(viewBarOver(header)).toBeNull();
	});
});
