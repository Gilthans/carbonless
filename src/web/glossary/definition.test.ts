// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu";
import {
	definitionDom,
	definitionLine,
	FILE_REF,
	firstLineText,
} from "./definition";

const files = new Set(["src/enrich/worker.ts", "docs/b.md"]);

const html = (text: string, paths?: ReadonlySet<string>) =>
	definitionDom(text, paths).innerHTML;

const fileRefs = (text: string, paths = files) =>
	[...definitionDom(text, paths).querySelectorAll(`a[${FILE_REF}]`)].map(
		(a) => [a.textContent, JSON.parse(a.getAttribute(FILE_REF) ?? "")],
	);

describe("definitionDom", () => {
	it("renders GitHub-flavored Markdown", () => {
		const dom = definitionDom("**Pulls** _jobs_:\n\n- one\n- two\n\n`code`");
		expect(dom.querySelector("strong")?.textContent).toBe("Pulls");
		expect(dom.querySelector("em")?.textContent).toBe("jobs");
		expect([...dom.querySelectorAll("li")].map((l) => l.textContent)).toEqual([
			"one",
			"two",
		]);
		expect(dom.querySelector("code")?.textContent).toBe("code");
	});

	it("keeps a plain definition's line breaks", () => {
		expect(definitionDom("one\ntwo").querySelectorAll("br")).toHaveLength(1);
	});

	it("strips scripts, handlers, javascript: and data: links and unsafe raw HTML", () => {
		const out = html(
			[
				"<script>alert(1)</script>",
				'<img src=x onerror="alert(2)">',
				"[js](javascript:alert(3)) [data](data:text/html,<b>x</b>)",
				'<a href="javascript:alert(4)" onclick="alert(5)">raw</a>',
				'<iframe src="https://example.com"></iframe>',
				'[rel](//evil.example/a) <a href="//evil.example">raw rel</a>',
				'<div style="position:fixed" data-crb-ref=\'{"path":"docs/b.md"}\'>styled</div>',
			].join("\n\n"),
			files,
		);
		expect(out).not.toMatch(
			/<script|onerror|onclick|javascript:|data:|<iframe|style=|data-crb|evil\.example/i,
		);
		expect(out).toContain("styled");
	});

	it("links: http(s) open in a new tab, a relative href is dropped and its text kept", () => {
		const dom = definitionDom(
			"[docs](https://example.com/x) and [here](../x.md) and [top](#a)",
		);
		const links = [...dom.querySelectorAll("a")];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"https://example.com/x",
		]);
		expect(links[0]?.getAttribute("target")).toBe("_blank");
		expect(links[0]?.getAttribute("rel")?.split(" ").sort()).toEqual([
			"noopener",
			"noreferrer",
		]);
		expect(dom.textContent?.trim()).toBe("docs and here and top");
	});

	it("images: never shown, their alt text stays", () => {
		const dom = definitionDom(
			"See ![the flow](https://example.com/a.png) and ![local](a.png).",
		);
		expect(dom.querySelector("img")).toBeNull();
		expect(dom.textContent?.trim()).toBe("See the flow and local.");
	});

	it("headings: bold text, never a heading", () => {
		const dom = definitionDom("# Big\n\n### Small\n\ntext");
		expect(dom.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
		expect(
			[...dom.querySelectorAll("strong")].map((s) => s.textContent),
		).toEqual(["Big", "Small"]);
	});

	it("path, path:line and path:start-end of the PR link, in code and in bare text", () => {
		expect(
			fileRefs(
				"In `src/enrich/worker.ts:12`, src/enrich/worker.ts:3-9 and `docs/b.md`; see docs/b.md.",
			),
		).toEqual([
			[
				"src/enrich/worker.ts:12",
				{ path: "src/enrich/worker.ts", start: 12, end: 12 },
			],
			[
				"src/enrich/worker.ts:3-9",
				{ path: "src/enrich/worker.ts", start: 3, end: 9 },
			],
			["docs/b.md", { path: "docs/b.md" }],
			["docs/b.md", { path: "docs/b.md" }],
		]);
		// Code stays code inside its link.
		const dom = definitionDom("`docs/b.md`", files);
		expect(dom.querySelector(`a[${FILE_REF}] > code`)?.textContent).toBe(
			"docs/b.md",
		);
	});

	it("a path the PR doesn't touch stays plain, code stays code; a word that only looks like a path never links", () => {
		const dom = definitionDom(
			"`src/other.ts:4`, src/other.ts, worker.ts, enrich, src/enrich, e.g. this",
			files,
		);
		expect(dom.querySelector("a")).toBeNull();
		expect(dom.querySelector("code")?.textContent).toBe("src/other.ts:4");
	});

	it("no file links without the PR's files, nor inside fenced code or a link", () => {
		expect(fileRefs("`docs/b.md`", new Set())).toEqual([]);
		expect(
			fileRefs("```\ndocs/b.md:3\n```\n\n[docs/b.md](https://example.com)"),
		).toEqual([]);
	});
});

describe("definitionLine", () => {
	it("is the first line's text with the Markdown marks gone", () => {
		expect(
			definitionLine(
				"**Pulls** _raw_ `Entities` from [the queue](https://x.y) ![img](https://x.y/a.png)\nmore",
			),
		).toBe("Pulls raw Entities from the queue img");
		expect(definitionLine("# A heading")).toBe("A heading");
		expect(definitionLine("- an item")).toBe("an item");
		expect(
			definitionLine("Uses <b>bold</b> &amp; <script>x</script>more"),
		).toBe("Uses bold & xmore");
		expect(definitionLine("")).toBe("");
	});

	it("never an empty row or raw marks: a leading fence, marks across the first line break, a reference link", () => {
		expect(definitionLine("```ts\nconst a = 1;\n```\nmore")).toBe(
			"const a = 1;",
		);
		expect(definitionLine("\n\nPulls **raw\nEntities** in")).toBe("Pulls raw");
		expect(definitionLine("See [the queue][1]\n\n[1]: https://x.y")).toBe(
			"See the queue",
		);
		expect(definitionLine("> A quote\n> more")).toBe("A quote");
		expect(definitionLine("<div>\nraw block\n</div>\n\nThen text")).toBe(
			"Then text",
		);
	});

	it("is cheap: tokens only, far less CPU than rendering the definition", () => {
		const texts = Array.from(
			{ length: 50 },
			(_, i) =>
				`**Pulls** raw \`Entities\` ${i} from [the queue](https://x.y) and the RoleMap;\n- one\n- two`,
		);
		// Unique texts, so nothing is remembered between them (definitionLine).
		const { ratio } = bestCpuRatio(
			() => {
				for (const t of texts) firstLineText(t);
			},
			() => {
				for (const t of texts) definitionDom(t);
			},
		);
		// Rendering pays marked's HTML, DOMPurify and a DOM parse a row;
		// the tokens alone measured under 0.1 of it (jsdom, devbox).
		expect(ratio).toBeLessThan(0.4);
	});
});
