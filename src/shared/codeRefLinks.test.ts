import { describe, expect, it } from "vitest";
import { commentForGithub } from "./codeRefLinks.js";

const C = "a1b2".repeat(10);
const at = { owner: "acme", repo: "widget", number: 12, commit: C };
const files = new Set(["src/a.ts", "docs/my notes.md", "src/__init__.py"]);
const blob = `https://github.com/acme/widget/blob/${C}`;

describe("a suggested comment's links as GitHub gets them (CAR-267)", () => {
	it("a link to a line of the PR's files is the permanent link at the answer's head", () => {
		expect(
			commentForGithub(
				"See [the `retry`](src/a.ts:88-91), [it](docs/my%20notes.md:3).",
				at,
				files,
			),
		).toBe(
			`See [the \`retry\`](${blob}/src/a.ts#L88-L91), [it](${blob}/docs/my%20notes.md?plain=1#L3).`,
		);
	});

	it("with no head, or for a file the PR hasn't, it is its words and path:line in plain text", () => {
		expect(commentForGithub("See [the retry](src/a.ts:8).", null, files)).toBe(
			"See the retry (src/a.ts:8).",
		);
		expect(commentForGithub("[x](src/b.ts:1-2)", at, files)).toBe(
			"x (src/b.ts:1-2)",
		);
		expect(commentForGithub("[x](lib/__b__.py:1)", at, files)).toBe(
			"x (lib/\\_\\_b\\_\\_.py:1)",
		);
		expect(commentForGithub("[src/b.ts:1](src/b.ts:1)", at, files)).toBe(
			"src/b.ts:1",
		);
	});

	it("leaves code, web links and any other text as written", () => {
		const text = [
			"`[x](src/a.ts:1)` [w](https://e.com:80) [m](mailto:a@b.c) [r](./x)",
			"",
			"```md",
			"[x](src/a.ts:1)",
			"```",
			"",
			"- [ ] src/a.ts:4",
		].join("\n");
		expect(commentForGithub(text, at, files)).toBe(text);
		// The same link after code that shows it: only the link changes.
		expect(
			commentForGithub("`[x](src/a.ts:1)` then [x](src/a.ts:1)", at, files),
		).toBe(`\`[x](src/a.ts:1)\` then [x](${blob}/src/a.ts#L1)`);
	});
});
