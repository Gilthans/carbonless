// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectionText } from "./SelectionBar";
import type { CodeSpan } from "./selectionActions";

afterEach(() => {
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

const line = (more: Partial<CodeSpan> = {}): CodeSpan => ({
	path: "a.ts",
	commit: "c",
	subject: "line",
	startSide: "RIGHT",
	side: "RIGHT",
	startLine: 1,
	line: 1,
	...more,
});

describe("selectionText", () => {
	it("reads one line's text; never walks a wider selection (the bar reads it every scroll frame)", () => {
		document.body.innerHTML =
			"<table><tr><td>roleMap one</td></tr><tr><td>two</td></tr></table>";
		const [a, b] = [...document.querySelectorAll("td")];
		const one = document.createRange();
		one.setStart(a?.firstChild as Text, 0);
		one.setEnd(a?.firstChild as Text, 7);
		expect(selectionText(one, line())).toBe("roleMap");
		const walk = vi.spyOn(document, "createTreeWalker");
		const two = document.createRange();
		two.setStart(a?.firstChild as Text, 0);
		two.setEnd(b?.firstChild as Text, 3);
		expect(selectionText(two, line({ line: 2 }))).toBeUndefined();
		expect(selectionText(two, line({ startSide: "LEFT" }))).toBeUndefined();
		expect(
			selectionText(two, { path: "a.ts", commit: "c", subject: "file" }),
		).toBeUndefined();
		expect(walk).not.toHaveBeenCalled();
	});
});
