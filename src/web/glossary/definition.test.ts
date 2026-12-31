// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../../test/cpu";
import {
	CODE_ADDRESS,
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

describe("definitionDom with named links (a chapter's text, CAR-537)", () => {
	const PATHS = new Set(["src/a.ts", "src/b c.ts", "javascript", "docs/b.md"]);
	const named = (text: string) => definitionDom(text, PATHS);
	const refs = (text: string) =>
		[...named(text).querySelectorAll(`a[${FILE_REF}]`)].map((a) => [
			a.textContent,
			JSON.parse(a.getAttribute(FILE_REF) ?? ""),
			[...a.attributes].map((x) => x.name),
		]);

	it("a Markdown link to path:line or path:start-end of the PR is a file link labelled with its text", () => {
		expect(
			refs("See [foldBook](src/a.ts:12) and [the loop](src/a.ts:12-20)."),
		).toEqual([
			["foldBook", { path: "src/a.ts", start: 12, end: 12 }, [FILE_REF]],
			["the loop", { path: "src/a.ts", start: 12, end: 20 }, [FILE_REF]],
		]);
		expect(refs("[spaced](<src/b c.ts:3>)")).toEqual([
			["spaced", { path: "src/b c.ts", start: 3, end: 3 }, [FILE_REF]],
		]);
	});

	it("keeps no address: the link holds only the checked ref", () => {
		const dom = named('[x](src/a.ts:3 "a title")');
		const a = dom.querySelector("a");
		expect(a?.getAttribute("href")).toBeNull();
		expect(a?.getAttribute("title")).toBeNull();
		expect(dom.innerHTML).not.toMatch(/invalid|target=|rel=/);
	});

	it("any other target is handled as today: a path not in the diff, a bad number, another scheme", () => {
		const dom = named(
			[
				"[gone](src/gone.ts:3)",
				"[zero](src/a.ts:0)",
				"[back](src/a.ts:9-3)",
				"[huge](src/a.ts:99999999999999999999)",
				"[bare](src/a.ts)",
				"[neg](src/a.ts:-1)",
				"[js](javascript:alert(1))",
				"[js1](javascript:1x)",
				"[ext](https://example.com/src/a.ts:3)",
				"[rel](./src/a.ts:3)",
			].join(" "),
		);
		expect(dom.querySelector(`a[${FILE_REF}]`)).toBeNull();
		const links = [...dom.querySelectorAll("a")];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"https://example.com/src/a.ts:3",
		]);
		expect(dom.textContent).toContain(
			"gone zero back huge bare neg js js1 ext rel",
		);
		expect(dom.innerHTML).not.toMatch(/javascript:|alert/);
	});

	it("a path named like a scheme links only as a checked line of that file", () => {
		expect(refs("[s](javascript:1)")).toEqual([
			["s", { path: "javascript", start: 1, end: 1 }, [FILE_REF]],
		]);
	});

	it("a label holding HTML, a script or an image keeps only safe markup", () => {
		const dom = named(
			'[<img src=x onerror="alert(1)"><script>alert(2)</script>**bold** <a href="https://evil.example">in</a>](src/a.ts:4) [![alt text](src/a.ts:1)](src/a.ts:2)',
		);
		expect(dom.innerHTML).not.toMatch(/<script|onerror|<img|alert\(/);
		const found = [...dom.querySelectorAll(`a[${FILE_REF}]`)].map((a) =>
			JSON.parse(a.getAttribute(FILE_REF) ?? ""),
		);
		expect(found).toContainEqual({ path: "src/a.ts", start: 2, end: 2 });
		expect(dom.textContent).toContain("alt text");
		// A file link never holds another link.
		expect(dom.querySelector(`a[${FILE_REF}] a`)).toBeNull();
	});

	it("a marker address the text writes itself is its text", () => {
		const dom = named(
			'[a](https://crb-ref.invalid/00/0) <a href="https://crb-ref.invalid/x/0">b</a> [c](src/a.ts:5)',
		);
		const links = [...dom.querySelectorAll("a")];
		expect(links).toHaveLength(1);
		expect(JSON.parse(links[0]?.getAttribute(FILE_REF) ?? "")).toEqual({
			path: "src/a.ts",
			start: 5,
			end: 5,
		});
		expect(dom.textContent).toContain("a b c");
	});

	it("bidi and zero-width characters stay text inside the rendered block", () => {
		const dom = named("abc\u202edef\u200b [x\u202e](src/a.ts:1)");
		expect(dom.localName).toBe("div");
		expect(dom.textContent).toContain("abc\u202edef\u200b");
		expect(dom.querySelector(`a[${FILE_REF}]`)?.textContent).toBe("x\u202e");
	});

	it("a named link with no text of its own reads as its checked target", () => {
		expect(
			refs(
				[
					"[](src/a.ts:3)",
					"[   ](src/a.ts:4-6)",
					"[![](https://e.example/i.png)](src/a.ts:5)",
					'[<a href="https://e.example">in</a>](src/a.ts:7)',
				].join(" "),
			).map(([text, ref]) => [text, ref]),
		).toEqual([
			["src/a.ts:3", { path: "src/a.ts", start: 3, end: 3 }],
			["src/a.ts:4-6", { path: "src/a.ts", start: 4, end: 6 }],
			["src/a.ts:5", { path: "src/a.ts", start: 5, end: 5 }],
			["src/a.ts:7", { path: "src/a.ts", start: 7, end: 7 }],
		]);
	});

	it("no placeholder address survives, even as text a raw textarea held", () => {
		const dom = named("foo <textarea>[x](src/a.ts:1)</textarea> bar");
		expect(dom.innerHTML).not.toMatch(/crb-ref\.invalid/i);
		expect(dom.textContent).toContain("src/a.ts:1");
	});

	it("a filled label is text, whatever the file is named", () => {
		const NAME = "x<a/href=https:/evil.example>y</a>.ts";
		const dom = definitionDom(`[](${NAME}:3)`, new Set([NAME]));
		const link = dom.querySelector(`a[${FILE_REF}]`);
		expect(link?.textContent).toBe(`${NAME}:3`);
		expect(link?.children).toHaveLength(0);
		expect(dom.querySelector("a[href]")).toBeNull();
	});

	it("no attribute takes a file's path: a link whose address swallowed a named link is its text", () => {
		const NAME = "a&bcc=evil@evil.example&x=";
		const dom = definitionDom(
			`<div><a href='mailto:team@good.example?subject=\n\n[x](${NAME}:1)\n\n<p>'>mail us</a></div>`,
			new Set([NAME]),
		);
		expect(dom.innerHTML).not.toMatch(/crb-ref\.invalid/i);
		for (const el of dom.querySelectorAll("*")) {
			for (const attr of el.attributes) {
				if (attr.name !== FILE_REF) {
					expect(attr.value, attr.name).not.toContain("evil@evil.example");
				}
			}
		}
		expect(dom.querySelector("a[href]")).toBeNull();
		expect(dom.textContent).toContain("mail us");
	});

	it("a label that shows nothing reads as its checked target", () => {
		const text = (md: string) =>
			named(md).querySelector(`a[${FILE_REF}]`)?.textContent;
		expect(text("[&#8203;](src/a.ts:3)")).toBe("src/a.ts:3");
		expect(text("[\u200e\u2060\u00ad](src/a.ts:3)")).toBe("src/a.ts:3");
		expect(text("[<svg>x</svg>](src/a.ts:3)")).toBe("src/a.ts:3");
		// Something that prints stays the label.
		expect(text("[\u{1F44D}](src/a.ts:3)")).toBe("\u{1F44D}");
	});

	it("no file link without the PR's files", () => {
		expect(definitionDom("[foldBook](src/a.ts:12)", new Set()).innerHTML).toBe(
			"<p>foldBook</p>\n",
		);
	});
});

describe("definitionDom with code links (CAR-267)", () => {
	const C = "a1b2".repeat(10);
	const GOOD = `crb:code/acme/api/87/${C}/src/a%20b.ts:3-5`;
	const links = (text: string) =>
		[...definitionDom(text).querySelectorAll(`a[${CODE_ADDRESS}]`)].map((a) => [
			a.textContent,
			a.getAttribute(CODE_ADDRESS),
			a.getAttribute("href"),
		]);

	it("holds the checked address, never the text's own; no PR files needed", () => {
		expect(links(`See [the \`queue\`](${GOOD}).`)).toEqual([
			[
				"the queue",
				JSON.stringify({
					owner: "acme",
					repo: "api",
					number: 87,
					commit: C,
					path: "src/a b.ts",
					start: 3,
					end: 5,
					side: "RIGHT",
				}),
				null,
			],
		]);
	});

	it("an address that isn't one stays its words, marked as no link", () => {
		expect(links(`[gone](crb:code/x) [](${GOOD}#x)`)).toEqual([
			["gone", "", null],
			["Not a code link crb can open", "", null],
		]);
	});

	it("can't be forged: a data attribute or a marker address of the text's own", () => {
		const dom = definitionDom(
			`<a data-crb-code='{"owner":"evil"}' href="https://crb-ref.invalid/0/0">x</a>`,
		);
		expect(dom.querySelector("a")).toBeNull();
		expect(dom.textContent).toContain("x");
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
