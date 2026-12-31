// @vitest-environment jsdom
import { marked } from "marked";
import { describe, expect, it } from "vitest";
import { asksBody, linksToFiles } from "./asksBody.js";

const OID = "a".repeat(40);
const AT = {
	owner: "acme",
	repo: "api",
	number: 7,
	commit: OID,
	files: new Set(["src/a.ts"]),
};
const BLOB = `https://github.com/acme/api/blob/${OID}`;
const body = (...texts: string[]) =>
	asksBody(
		texts.map((text) => ({ text })),
		AT,
	);

describe("asksBody", () => {
	it("is a numbered list, one ask too", () => {
		expect(body("Add a test")).toBe("1. Add a test");
		expect(body("Add a test", "Split `a.ts`")).toBe(
			"1. Add a test\n2. Split `a.ts`",
		);
	});

	it("a crb code address goes as GitHub's permanent link, as in every posted comment (CAR-267)", () => {
		const crb = `crb:code/acme/api/7/${OID}/src/a.ts:3-4`;
		expect(body(`Test [a.ts:3](${crb}), please`)).toBe(
			`1. Test [a.ts:3](${BLOB}/src/a.ts#L3-L4), please`,
		);
		// In code it is what the ask is about, as written.
		expect(body(`Drop \`${crb}\``)).toBe(`1. Drop \`${crb}\``);
		// Not an address: as written.
		expect(body("See crb:code/x")).toBe("1. See crb:code/x");
	});

	it("a link to path:line goes as GitHub's permanent link on the head, as a suggested comment's; to a file the PR hasn't, as its words", () => {
		expect(body("Test [the handler](src/a.ts:10), [it](src/a.ts:3-4)")).toBe(
			`1. Test [the handler](${BLOB}/src/a.ts#L10), [it](${BLOB}/src/a.ts#L3-L4)`,
		);
		expect(body("Test [the handler](lib/b.ts:10)")).toBe(
			"1. Test the handler (lib/b.ts:10)",
		);
		expect(asksBody([{ text: "Test [it](src/a.ts:10)" }], null)).toBe(
			"1. Test it (src/a.ts:10)",
		);
		// Bare, or in code: as typed.
		const typed = "See src/a.ts:10 and `[it](src/a.ts:10)`";
		expect(body(typed)).toBe(`1. ${typed}`);
	});

	it("a link in what is escaped is one all the same, and one that becomes its words hides none of them", () => {
		expect(body("<!-- [it](src/a.ts:1) -->")).toBe(
			`1. \\<!-- [it](${BLOB}/src/a.ts#L1) -->`,
		);
		expect(body("[nit]: [it](src/a.ts:1)")).toBe(
			`1. \\[nit]: [it](${BLOB}/src/a.ts#L1)`,
		);
		expect(body("[[nit]: rename](lib/b.ts:1)")).toBe(
			"1. \\[nit]: rename (lib/b.ts:1)",
		);
		expect(body("[[nit]: rename](src/a.ts:1)")).toBe(
			`1. [[nit]: rename](${BLOB}/src/a.ts#L1)`,
		);
		expect(body("[~~~ left](lib/b.ts:1)", "b")).toBe(
			"1. \\~~~ left (lib/b.ts:1)\n2. b",
		);
	});

	it("says whether the PR's files matter to it", () => {
		const says = (text: string) => linksToFiles([{ text: "a" }, { text }]);
		expect(says("Test [it](src/a.ts:10)")).toBe(true);
		expect(says("Test [it](<src/(a) b.ts:10>)")).toBe(true);
		// Each of these posts another text once the PR has the file.
		const all = { ...AT, files: new Set(["a.ts", "Makefile", "README.md"]) };
		for (const text of [
			"Test <a.ts:10>",
			"<Makefile:3>",
			"<README.md:5-6>",
			"[it](a.ts:1 'title')",
			"[it](a.ts\\:1)",
			"[it](\n a.ts:1)",
			"[it][a]\n\n[a]: a.ts:1",
		]) {
			const asks = [{ text }];
			expect(asksBody(asks, all), text).not.toBe(asksBody(asks, null));
			expect(linksToFiles(asks), text).toBe(true);
		}
		expect(says("Test src/a.ts:10, [it](https://example.com/a)")).toBe(false);
	});

	it("escapes as every posted comment: a tag GitHub drops, not one it shows as text, a mention left", () => {
		expect(body("Return List<String>, @octo-author")).toBe(
			"1. Return List\\<String>, @octo-author",
		);
		// GitHub shows a script tag as text (GFM's tag filter).
		expect(body("<script>alert(1)</script>")).toBe(
			"1. <script>alert(1)</script>",
		);
	});

	it("an HTML comment is shown, never hidden, and can't swallow the asks after it", () => {
		expect(body("a <!-- b", "c", "d --> e")).toBe(
			"1. a \\<!-- b\n2. c\n3. d --> e",
		);
		expect(body("<!-- crb:v1 id=tri.x -->")).toBe(
			"1. \\<!-- crb:v1 id=tri.x -->",
		);
		// Typed escaped already.
		expect(body("\\<!-- b")).toBe("1. \\<!-- b");
		const html = marked.parse(body("a <!-- b", "c")) as string;
		expect(html).not.toContain("<!--");
	});

	it("a comment in a code span stays as typed; a tag's backtick opens no span", () => {
		expect(body("Drop `<!-- x -->` here")).toBe("1. Drop `<!-- x -->` here");
		expect(body("``a ` <!-- b``")).toBe("1. ``a ` <!-- b``");
		expect(body("a ` <!-- b")).toBe("1. a ` \\<!-- b");
		expect(body('<b title="`">x</b> <!-- y`')).toBe(
			'1. <b title="`">x</b> \\<!-- y`',
		);
	});

	it("whatever an ask starts with or holds, its words show, and those of the asks around it", () => {
		for (const text of [
			"<!-- x --> return List<String>",
			"a <!-- x --> then List<String>",
			"<?php tag is missing",
			"- <?php tag is missing",
			"<!DOCTYPE is missing",
			"<![CDATA[ is left open",
			"[nit]: rename",
			"[nit]: rename 'the variable'",
			"[a \\] b]: rename",
			"> [nit]: rename",
			"- [nit]: rename",
			"[^1]: rename this",
			"``` is left open",
			"~~~ is left open",
			"- ```js is left open",
		]) {
			const html = marked.parse(body("Before it", text, "After it")) as string;
			const shown = new DOMParser().parseFromString(html, "text/html").body;
			const said = shown.textContent?.replace(/\s+/g, " ") ?? "";
			for (const word of `Before it ${text} After it`.split(/\s+/)) {
				// Markers of a list or a quote are drawn, not written.
				if (/^[->]$/.test(word)) continue;
				expect(said, `${text} -> ${html}`).toContain(word.replace("\\]", "]"));
			}
			expect(shown.querySelectorAll("ol > li")).toHaveLength(3);
		}
	});

	it("a link, a task's box and code stay as typed", () => {
		for (const text of [
			"[nit](https://example.com/a): rename",
			"[ ] do it",
			"`<?php` and `<!DOCTYPE>` are missing",
			"```a``` is code",
		]) {
			expect(body(text)).toBe(`1. ${text}`);
		}
	});
});
