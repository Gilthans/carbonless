import { describe, expect, it } from "vitest";
import {
	GITHUB_NAME,
	GITHUB_NAME_MAX,
	githubArtifactName,
	githubBaseName,
	isGithubArtifactName,
} from "./artifacts";

/**
 * GitHub's own rule for an artifact's name, as its 422 states it (a real
 * PR, 2026-12-21), written out here apart from the code's copy: a test
 * against this catches a drift in either.
 */
const GITHUB_RULE = /^[\p{L}\p{N}]\p{M}*(?:[ ._-]*[\p{L}\p{N}]\p{M}*)*$/u;

/** The name, or the test fails with the refusal. */
const nameOf = (path: string, taken?: Set<string>) => {
	const made = githubArtifactName(path, taken);
	if ("refused" in made) throw new Error(made.refused);
	return made.name;
};

describe("a local artifact path's GitHub name (CAR-613)", () => {
	it("is GitHub's rule, character for character", () => {
		expect(GITHUB_NAME.source).toBe(GITHUB_RULE.source);
		expect(GITHUB_NAME.flags).toBe(GITHUB_RULE.flags);
	});

	// path → name: every one, and its base name, matches GitHub's rule.
	const table: [string, string][] = [
		["report.md", "report.md"],
		["perf/report.md", "perf - report.md"],
		["a/b/c d.markdown", "a - b - c d.markdown"],
		["Perf Report.md", "Perf Report.md"],
		// Parentheses are no name characters: a space each, runs collapsed.
		["report (base).md", "report base.md"],
		["plan (2).md", "plan 2.md"],
		["(draft) notes.md", "draft notes.md"],
		["a+b&c#d.md", "a b c d.md"],
		["a  \t b.md", "a b.md"],
		// Leading and trailing separators trimmed, inner runs kept.
		[".notes.md", "notes.md"],
		["docs/.hidden", "docs - hidden"],
		["notes/", "notes"],
		["_x_/-y-.md", "x - y.md"],
		["trailing-.md", "trailing.md"],
		["a._-b.md", "a._-b.md"],
		["a b /c.md", "a b - c.md"],
		// Unicode letters and digits, with their combining marks.
		["résumé/日本語.md", "résumé - 日本語.md"],
		["re\u0301sume\u0301.md", "re\u0301sume\u0301.md"],
		["\u0301x.md", "x.md"],
		["x/\u0301y.md", "x - y.md"],
		["١٢٣ تقرير.md", "١٢٣ تقرير.md"],
		// Emoji and symbols are no name characters.
		["🚀 launch.md", "launch.md"],
		["launch 🚀.md", "launch.md"],
		// Control and bidi characters never reach the name.
		["a\u202Eb.md", "a b.md"],
	];
	it.each(table)("%j → %j", (path, name) => {
		const made = nameOf(path);
		expect(made).toBe(name);
		expect(made).toMatch(GITHUB_RULE);
		expect(githubBaseName(made)).toMatch(GITHUB_RULE);
		expect(made).not.toContain("/");
	});

	it("refuses a path with no letter or digit, saying why", () => {
		for (const path of ["___.md", "-/_.md", "🚀🚀.md", "(-).md", "/", ""]) {
			expect(githubArtifactName(path), path).toEqual({
				refused: "Name has no letter or digit",
			});
		}
	});

	it("cuts a long path to fit, with room for the suffixes", () => {
		const long = `${"a".repeat(80)}/${"b".repeat(80)}/${"c".repeat(80)}.md`;
		const name = nameOf(long);
		expect(name.length).toBeLessThanOrEqual(GITHUB_NAME_MAX);
		expect(name.endsWith(".md")).toBe(true);
		expect(name).toMatch(GITHUB_RULE);
		const base = githubBaseName(name.replace(/\.md$/, " 99.md"));
		expect(base.length).toBeLessThanOrEqual(GITHUB_NAME_MAX);
		expect(base).toMatch(GITHUB_RULE);
		// A cut that ends on the joiner backs up to a letter.
		expect(nameOf(`${"a".repeat(220)}/b.md`)).toMatch(/a\.md$/);
		// Characters outside the BMP count two each in the length.
		const wide = nameOf(`${"𝐀".repeat(200)}.md`);
		expect(
			githubBaseName(wide.replace(/\.md$/, " 99.md")).length,
		).toBeLessThanOrEqual(GITHUB_NAME_MAX);
		expect(wide).toMatch(GITHUB_RULE);
	});

	it("gives a colliding path ' 2', ' 3' before the extension, the same every time", () => {
		const taken = new Set(["perf - report.md"]);
		expect(nameOf("perf/report.md", taken)).toBe("perf - report 2.md");
		expect(nameOf("perf/report.md", taken)).toBe("perf - report 2.md");
		taken.add("perf - report 2.md");
		expect(nameOf("perf/report.md", taken)).toBe("perf - report 3.md");
		// A taken base name counts too: its head side would share it.
		expect(nameOf("x.md", new Set([githubBaseName("x.md")]))).toBe("x 2.md");
		// And a name taken as some other path's base side.
		expect(nameOf("plan/base.md", new Set(["plan - base.md"]))).toBe(
			"plan - base 2.md",
		);
	});

	it("a suffix never lands on another path's name, nor its base side on one", () => {
		// "plan.md" is linked; "plan 2.md" is another path's own name.
		const taken = new Set([
			"plan.md",
			githubBaseName("plan.md"),
			"plan 2.md",
			githubBaseName("plan 2.md"),
		]);
		const name = nameOf("plan.md", taken);
		expect(name).toBe("plan 3.md");
		expect(taken.has(githubBaseName(name))).toBe(false);
	});

	it("refuses when every numbered name is taken", () => {
		const taken = new Set(["x.md"]);
		for (let n = 2; n <= 99; n++) taken.add(`x ${n}.md`);
		expect(githubArtifactName("x.md", taken)).toEqual({
			refused: "Too many artifacts with this name",
		});
	});

	it("names a base side '<stem> - base<ext>'", () => {
		expect(githubBaseName("perf - report.md")).toBe("perf - report - base.md");
		expect(githubBaseName("notes")).toBe("notes - base");
		expect(githubBaseName("perf - report.md")).toMatch(GITHUB_RULE);
	});

	it("isGithubArtifactName refuses what GitHub refuses", () => {
		for (const bad of [
			"",
			" a.md",
			"a.md ",
			"-a.md",
			"a-",
			"a/b.md",
			"a\nb.md",
			"Perf Report (2).md",
			"a (base).md",
			"\u0301a",
			"🚀",
			"a".repeat(GITHUB_NAME_MAX + 1),
			7,
		]) {
			expect(isGithubArtifactName(bad), String(bad)).toBe(false);
		}
		expect(isGithubArtifactName("a")).toBe(true);
		expect(isGithubArtifactName("Perf Report 2.md")).toBe(true);
		expect(isGithubArtifactName("e\u0301")).toBe(true);
	});
});
