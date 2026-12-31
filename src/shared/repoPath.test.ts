import { describe, expect, it } from "vitest";
import { isSafePath, validOwnerRepo } from "./repoPath.js";

describe("isSafePath", () => {
	it("refuses absolute paths and .. segments", () => {
		expect(isSafePath("src/x.ts")).toBe(true);
		expect(isSafePath("a..b/c")).toBe(true);
		for (const p of ["", "/etc/passwd", "../x", "a/../../x", "a/..", "a\0b"])
			expect(isSafePath(p)).toBe(false);
	});
});

describe("validOwnerRepo", () => {
	it("takes GitHub's names and nothing that is another path segment", () => {
		expect(validOwnerRepo("acme", "widget.js")).toBe(true);
		for (const [o, r] of [
			["", "x"],
			["acme", ".."],
			["acme", "."],
			["-acme", "x"],
			["acme", "a/b"],
			["ac me", "x"],
			["acme", "x?y"],
		] as const) {
			expect(validOwnerRepo(o, r)).toBe(false);
		}
	});
});
