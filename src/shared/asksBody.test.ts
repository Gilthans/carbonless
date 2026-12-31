// @vitest-environment jsdom
import { marked } from "marked";
import { describe, expect, it } from "vitest";
import { asksBody } from "./asksBody.js";

const body = (...texts: string[]) => asksBody(texts.map((text) => ({ text })));

describe("asksBody", () => {
	it("is a numbered list, one ask too", () => {
		expect(body("Add a test")).toBe("1. Add a test");
		expect(body("Add a test", "Split `a.ts`")).toBe(
			"1. Add a test\n2. Split `a.ts`",
		);
	});

	it("a crb code address goes as GitHub's permanent link, as in every posted comment (CAR-267)", () => {
		const oid = "a".repeat(40);
		const blob = `https://github.com/acme/api/blob/${oid}/src/a.ts#L3-L4`;
		expect(
			body(`Test [a.ts:3](crb:code/acme/api/7/${oid}/src/a.ts:3-4), please`),
		).toBe(`1. Test [a.ts:3](${blob}), please`);
		// Not an address: as written.
		expect(body("See crb:code/x")).toBe("1. See crb:code/x");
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
