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

	const link = (words: string, line: number) =>
		`[${words}](${blob}/src/a.ts#L${line})`;

	it("finds every link by where it is: code in a link's words, and the same code again later", () => {
		const as = (text: string) => commentForGithub(text, at, files);
		expect(
			as(
				"See [`refresh`](src/a.ts:4) and [the retry](src/a.ts:9): `refresh` throws.",
			),
		).toBe(
			`See ${link("`refresh`", 4)} and ${link("the retry", 9)}: \`refresh\` throws.`,
		);
		// The same link twice, and as code before, between and after.
		const one = "[x](src/a.ts:1)";
		expect(as(`\`${one}\` ${one} \`${one}\` ${one} \`${one}\``)).toBe(
			`\`${one}\` ${link("x", 1)} \`${one}\` ${link("x", 1)} \`${one}\``,
		);
		expect(as(`**${one}** and _see ${one}_ | ${one}`)).toBe(
			`**${link("x", 1)}** and _see ${link("x", 1)}_ | ${link("x", 1)}`,
		);
	});

	it("leaves a fence's content alone wherever it is, and changes the same link around it", () => {
		const as = (text: string) => commentForGithub(text, at, files);
		const crb = `crb:code/acme/widget/12/${C}/src/a.ts:1`;
		const fence = (pad: string) =>
			["```md", "[x](src/a.ts:1)", crb, "```"]
				.map((l) => `${pad}${l}`)
				.join("\n");
		const x = "[x](src/a.ts:1)";
		const y = link("x", 1);
		for (const [pad, first] of [
			["", ""],
			["  ", "- "],
			["> ", "> "],
		] as const) {
			const at = (l: string) =>
				`${first}${l} before\n${pad.trimEnd()}\n${fence(pad)}\n${pad.trimEnd()}\n${pad}${l} after`;
			expect(as(at(x)), pad).toBe(at(y));
		}
		expect(as(`\`${crb}\` and ${crb}.`)).toBe(
			`\`${crb}\` and ${blob}/src/a.ts#L1.`,
		);
	});

	it("follows links into lists, tables, quotes and over a line's end", () => {
		const as = (text: string) => commentForGithub(text, at, files);
		const x = "[x](src/a.ts:1)";
		const y = link("x", 1);
		for (const text of [
			(l: string) => `- \`x\` ${l}\n  - ${l} \`x\`\n- [ ] ${l}`,
			(l: string) => `| a | \`x\` |\n| - | - |\n| ${l} | ${l} |`,
			(l: string) => `> \`x\`\n> ${l}\n>\n> > ${l}`,
			(l: string) => `# ${l}\n\n<b>${l}</b>\r\n${l}`,
		]) {
			expect(as(text(x))).toBe(text(y).replaceAll("\r\n", "\n"));
		}
		expect(as("> see [the\n> retry](src/a.ts:2)")).toBe(
			`> see ${link("the\n> retry", 2)}`.replace("the\n> retry", "the\nretry"),
		);
	});
});
