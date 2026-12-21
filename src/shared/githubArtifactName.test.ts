import { describe, expect, it } from "vitest";
import {
	GITHUB_NAME_MAX,
	githubArtifactName,
	githubBaseName,
	isGithubArtifactName,
} from "./artifacts";

/** The name, or the test fails with the refusal. */
const nameOf = (path: string, taken?: Set<string>) => {
	const made = githubArtifactName(path, taken);
	if ("refused" in made) throw new Error(made.refused);
	return made.name;
};

describe("a local artifact path's GitHub name (CAR-613)", () => {
	it("joins the segments with ' - ' and keeps the extension", () => {
		expect(nameOf("report.md")).toBe("report.md");
		expect(nameOf("perf/report.md")).toBe("perf - report.md");
		expect(nameOf("a/b/c d.markdown")).toBe("a - b - c d.markdown");
	});

	it("keeps spaces and Unicode letters, turns what GitHub refuses into _", () => {
		expect(nameOf("Perf Report.md")).toBe("Perf Report.md");
		expect(nameOf("résumé/日本語.md")).toBe("résumé - 日本語.md");
		expect(nameOf("a+b&c#d.md")).toBe("a_b_c_d.md");
		// Never a /, whatever the path: it is the joiner's.
		expect(nameOf("x/y.md")).not.toContain("/");
		// A path's own parentheses can't pass for crb's suffixes.
		expect(nameOf("report (base).md")).toBe("report _base.md");
		// Control and bidi characters never reach the name.
		expect(nameOf("a\u202Eb.md")).toBe("a_b.md");
	});

	it("starts and ends with a letter or digit", () => {
		expect(nameOf(".notes.md")).toBe("notes.md");
		expect(nameOf("_x_/-y-.md")).toBe("x_ - -y.md");
		for (const p of [".notes.md", "_x_/-y-.md", "a b /c.md"]) {
			expect(isGithubArtifactName(nameOf(p))).toBe(true);
		}
	});

	it("refuses a path with no letter or digit", () => {
		expect(githubArtifactName("___.md")).toEqual({
			refused: "Name has no letter or digit",
		});
		expect(githubArtifactName("-/_.md")).toEqual({
			refused: "Name has no letter or digit",
		});
	});

	it("cuts a long path to fit, with room for the suffixes", () => {
		const long = `${"a".repeat(80)}/${"b".repeat(80)}/${"c".repeat(80)}.md`;
		const name = nameOf(long);
		expect(name.length).toBeLessThanOrEqual(GITHUB_NAME_MAX);
		expect(name.endsWith(".md")).toBe(true);
		expect(isGithubArtifactName(githubBaseName(name))).toBe(true);
		expect(isGithubArtifactName(name.replace(/\.md$/, " (99).md"))).toBe(true);
		// A cut that ends on the joiner backs up to a letter.
		const atJoin = `${"a".repeat(213)}/b.md`;
		expect(nameOf(atJoin)).toMatch(/a\.md$/);
	});

	it("gives a colliding path ' (2)', ' (3)' before the extension, the same every time", () => {
		const taken = new Set(["perf - report.md"]);
		expect(nameOf("perf/report.md", taken)).toBe("perf - report (2).md");
		expect(nameOf("perf/report.md", taken)).toBe("perf - report (2).md");
		taken.add("perf - report (2).md");
		expect(nameOf("perf/report.md", taken)).toBe("perf - report (3).md");
		// A taken base name counts too: its head side would share it.
		expect(nameOf("x.md", new Set([githubBaseName("x.md")]))).toBe("x (2).md");
	});

	it("names a base side '<stem> (base)<ext>'", () => {
		expect(githubBaseName("perf - report.md")).toBe("perf - report (base).md");
		expect(githubBaseName("notes")).toBe("notes (base)");
		expect(isGithubArtifactName(githubBaseName("perf - report.md"))).toBe(true);
	});

	it("isGithubArtifactName refuses what GitHub refuses", () => {
		for (const bad of [
			"",
			" a.md",
			"a.md ",
			"-a.md",
			"a/b.md",
			"a\nb.md",
			"a".repeat(GITHUB_NAME_MAX + 1),
			7,
		]) {
			expect(isGithubArtifactName(bad), String(bad)).toBe(false);
		}
		expect(isGithubArtifactName("a")).toBe(true);
		expect(isGithubArtifactName("Perf Report (2).md")).toBe(true);
	});
});
