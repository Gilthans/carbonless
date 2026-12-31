import { Lexer, type Tokens, walkTokens } from "marked";
import { describe, expect, it } from "vitest";
import {
	addressesIn,
	type CodeAddress,
	codeAddress,
	forGithub,
	githubPermalink,
	isCodeAddress,
	parseCodeAddress,
	parsePathLines,
} from "./codeRef.js";

const C = "a1b2".repeat(10);
const B = "0f".repeat(20);
const F = "9e".repeat(20);

const address = (over: Partial<CodeAddress> = {}): CodeAddress => ({
	owner: "acme",
	repo: "widget",
	number: 123,
	commit: C,
	path: "src/auth/token.ts",
	start: 40,
	end: 44,
	side: "RIGHT",
	...over,
});
const GOOD = `crb:code/acme/widget/123/${C}/src/auth/token.ts:40-44`;

/** Paths Markdown or a URL would read as something else. */
const AWKWARD = [
	"docs/my notes.md",
	"a:b/c:12.ts",
	"app/(group)/[id]/page.tsx",
	"what?.ts",
	"c#/x#1.cs",
	"100%/%20.txt",
	"שלום/日本語.ts",
	"it's/a*b_c~d.ts",
	'q"uote/<T>.ts',
	"back`tick/a&b=c.ts",
	"a\\b.ts",
	".github/x..y.yml",
];

describe("the address of code in any PR", () => {
	it("reads back what it was built from", () => {
		expect(codeAddress(address())).toBe(GOOD);
		expect(parseCodeAddress(GOOD)).toEqual(address());
		const one = address({ end: 40 });
		expect(codeAddress(one)).toBe(GOOD.replace("-44", ""));
		expect(parseCodeAddress(codeAddress(one) as string)).toEqual(one);
	});

	it("carries removed code's merge base and the since view's patch set", () => {
		for (const a of [
			address({ side: "LEFT", base: B }),
			address({ from: F }),
			address({ side: "LEFT", base: B, from: F }),
		]) {
			expect(parseCodeAddress(codeAddress(a) as string)).toEqual(a);
		}
		expect(codeAddress(address({ side: "LEFT", base: B }))).toBe(
			`${GOOD}?side=LEFT&base=${B}`,
		);
	});

	it.each(AWKWARD)("%s survives the address and Markdown", (path) => {
		const a = address({ path, side: "LEFT", base: B });
		const href = codeAddress(a) as string;
		expect(parseCodeAddress(href)).toEqual(a);
		const links: Tokens.Link[] = [];
		void walkTokens(
			new Lexer({ gfm: true }).lex(`See [it](${href}), now.`),
			(t) => {
				if (t.type === "link") links.push(t as Tokens.Link);
			},
		);
		expect(links.map((l) => l.href)).toEqual([href]);
	});

	it.each([
		["another kind", GOOD.replace("code/", "chapter/")],
		["the scheme in capitals", GOOD.replace("crb:", "CRB:")],
		["an owner with a slash", GOOD.replace("acme", "ac/me")],
		["a repo that climbs", GOOD.replace("widget", "..")],
		["a host in the owner", GOOD.replace("acme", "evil.com")],
		["PR 0", GOOD.replace("/123/", "/0/")],
		["a PR past GitHub's", GOOD.replace("/123/", "/9999999999/")],
		["a PR that is no number", GOOD.replace("/123/", "/1e3/")],
		["a short commit", GOOD.replace(C, C.slice(0, 7))],
		["a commit in capitals", GOOD.replace(C, C.toUpperCase())],
		["a branch for the commit", GOOD.replace(C, "main")],
		["no path", `crb:code/acme/widget/123/${C}/:4`],
		["an absolute path", `crb:code/acme/widget/123/${C}//etc/passwd:4`],
		["a path that climbs", `crb:code/acme/widget/123/${C}/a/../../b:4`],
		["an encoded climb", `crb:code/acme/widget/123/${C}/%2e%2e/b:4`],
		["an encoded NUL", `crb:code/acme/widget/123/${C}/a%00b:4`],
		["an encoded newline", `crb:code/acme/widget/123/${C}/a%0Ab:4`],
		["an option for a path", `crb:code/acme/widget/123/${C}/--output=x:4`],
		["a broken escape", `crb:code/acme/widget/123/${C}/a%zz:4`],
		["no lines", GOOD.replace(":40-44", "")],
		["line 0", GOOD.replace(":40-44", ":0")],
		["a reversed range", GOOD.replace(":40-44", ":44-40")],
		["a line past any file's", GOOD.replace(":40-44", ":99999999")],
		["a fragment", `${GOOD}#x`],
		["LEFT with no base", `${GOOD}?side=LEFT`],
		["a base with no LEFT", `${GOOD}?base=${B}`],
		["a side that is none", `${GOOD}?side=UP&base=${B}`],
		["a base that is no commit", `${GOOD}?side=LEFT&base=main`],
		["a from that is no commit", `${GOOD}?from=3`],
		["an unknown part", `${GOOD}?key=1`],
		["a part twice", `${GOOD}?from=${F}&from=${F}`],
	])("refuses %s", (_, href) => {
		expect(parseCodeAddress(href)).toBeNull();
	});

	it("builds nothing it wouldn't read", () => {
		expect(codeAddress(address({ path: "../x" }))).toBeNull();
		expect(codeAddress(address({ path: "a\ud800.ts" }))).toBeNull();
		expect(codeAddress(address({ side: "LEFT" }))).toBeNull();
		expect(codeAddress(address({ start: 0, end: 0 }))).toBeNull();
	});

	it("tells an address meant as code, valid or not, from any other link", () => {
		for (const href of [GOOD, "crb:code/x", "crb:code", "CRB:code/x"]) {
			expect(isCodeAddress(href)).toBe(true);
		}
		for (const href of ["crb:c/01", "crb:codes/x", "https://crb:code/", "a"]) {
			expect(isCodeAddress(href)).toBe(false);
		}
	});
});

describe("a file of this PR (path:line)", () => {
	it("takes everything before the last colon as the path", () => {
		expect(parsePathLines("src/a.ts:4")).toEqual({
			path: "src/a.ts",
			start: 4,
			end: 4,
		});
		expect(parsePathLines("a:1/b c.ts:4-9")).toEqual({
			path: "a:1/b c.ts",
			start: 4,
			end: 9,
		});
		for (const t of ["src/a.ts", ":4", "a:0", "a:9-4", "a:99999999", "a:x"]) {
			expect(parsePathLines(t)).toBeNull();
		}
	});
});

describe("GitHub's permanent link", () => {
	it("names the lines on the commit they count on", () => {
		expect(githubPermalink(address())).toBe(
			`https://github.com/acme/widget/blob/${C}/src/auth/token.ts#L40-L44`,
		);
		expect(githubPermalink(address({ side: "LEFT", base: B, end: 40 }))).toBe(
			`https://github.com/acme/widget/blob/${B}/src/auth/token.ts#L40`,
		);
		// GitHub renders Markdown: a line needs its source.
		expect(githubPermalink(address({ path: "docs/a b#1.md" }))).toBe(
			`https://github.com/acme/widget/blob/${C}/docs/a%20b%231.md?plain=1#L40-L44`,
		);
	});

	it("leaves a sentence's punctuation after a bare address out of it", () => {
		const url = `https://github.com/acme/widget/blob/${C}/src/auth/token.ts#L40-L44`;
		expect(forGithub(`See ${GOOD}. Or ${GOOD}, or ${GOOD}?!`)).toBe(
			`See ${url}. Or ${url}, or ${url}?!`,
		);
		expect(addressesIn(`See ${GOOD}. And crb:code/x.`)).toEqual([GOOD]);
	});

	it("replaces every valid address in a comment, and nothing else", () => {
		expect(
			forGithub(
				`See [the refresh](${GOOD}) and <${GOOD}?from=${F}>.\n\n[x](crb:code/bad) [y](src/a.ts:4)`,
			),
		).toBe(
			`See [the refresh](https://github.com/acme/widget/blob/${C}/src/auth/token.ts#L40-L44) and <https://github.com/acme/widget/blob/${C}/src/auth/token.ts#L40-L44>.\n\n[x](crb:code/bad) [y](src/a.ts:4)`,
		);
	});
});
