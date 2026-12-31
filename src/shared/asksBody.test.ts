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
});
