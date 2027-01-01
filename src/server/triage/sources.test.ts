import { describe, expect, it, vi } from "vitest";
import type { Source } from "../../shared/triage.js";
import { sanitizeThirdParty } from "../agent/prompt.js";
import { checkSources, onceEach, type SourceContext } from "./sources.js";

const HEAD = "1".repeat(40);
const BASE = "b".repeat(40);
const OLD = "0".repeat(40);
const passing = (name: string) => ({ name, status: "passing" as const });

/** A review: its diff, tree, checks, texts and artifacts. */
const context = (over: Partial<SourceContext> = {}): SourceContext => ({
	head: HEAD,
	base: BASE,
	files: [
		{ path: "src/a.ts", status: "modified" },
		{ path: "gone.ts", status: "deleted" },
		{ path: "new-name.ts", oldPath: "old-name.ts", status: "renamed" },
		{ path: "vendor/lib", status: "modified" },
	],
	artifacts: async () => [
		{ path: "report.md", side: "head", commit: HEAD },
		{ path: "before.png", side: "base", commit: BASE },
		{ path: "old.md", side: "head", commit: OLD },
		// The base's file under the head's commit is no evidence of the base.
		{ path: "wrong.md", side: "base", commit: HEAD },
	],
	fileSize: async (path) =>
		["src/a.ts", "new-name.ts", "test/other.test.ts", "logo.png"].includes(path)
			? 100
			: path === "huge.sql"
				? 1e9
				: null,
	lineCount: async (path) => (path === "logo.png" ? null : 12),
	checks: async () => [passing("build"), passing("e2e (1/6)")],
	description: async () => "",
	comments: async () => [],
	...over,
});

const check = async (source: Source, over: Partial<SourceContext> = {}) => {
	const [why] = checkSources([source], context(over));
	return why;
};
const say = (description: string) => ({ description: async () => description });
const comment = (body: string, ...ids: string[]) => ({
	comments: async () => [{ ids, body }],
});

describe("an artifact", () => {
	it("attached at the head or the merge base resolves", async () => {
		expect(await check({ artifact: "report.md" })).toBeNull();
		expect(await check({ artifact: "report.md", side: "head" })).toBeNull();
		expect(await check({ artifact: "before.png" })).toBeNull();
		expect(await check({ artifact: "before.png", side: "base" })).toBeNull();
	});

	it("on the other side, at an earlier commit only, or never attached is refused", async () => {
		expect(await check({ artifact: "report.md", side: "base" })).toMatch(
			/"report\.md".*merge base/,
		);
		expect(await check({ artifact: "old.md" })).toMatch(
			/"old\.md".*0000000 only/,
		);
		expect(await check({ artifact: "wrong.md" })).toMatch(/"wrong\.md"/);
		expect(await check({ artifact: "none.md" })).toMatch(
			/no artifact "none\.md"/,
		);
	});
});

describe("a file", () => {
	it("of the diff or the head's tree resolves, with lines inside it", async () => {
		expect(await check({ file: "src/a.ts" })).toBeNull();
		expect(await check({ file: "src/a.ts", range: [1, 12] })).toBeNull();
		// Not in the diff: a test the PR leaves alone.
		expect(
			await check({ file: "test/other.test.ts", range: [12, 12] }),
		).toBeNull();
		// A submodule is no file of the tree, and in the diff all the same.
		expect(await check({ file: "vendor/lib" })).toBeNull();
	});

	it("lines past its end are refused, with how many it has", async () => {
		expect(await check({ file: "src/a.ts", range: [10, 13] })).toMatch(
			/lines 10 to 13 of "src\/a\.ts".*12 lines/,
		);
	});

	it("a deleted one is in the diff, but has no lines at the head", async () => {
		expect(await check({ file: "gone.ts" })).toBeNull();
		expect(await check({ file: "gone.ts", range: [1, 1] })).toMatch(
			/"gone\.ts".*deleted/,
		);
	});

	it("lines of a binary, an oversized file or a submodule are refused", async () => {
		expect(await check({ file: "logo.png", range: [1, 1] })).toMatch(/binary/);
		const lineCount = vi.fn(async () => 1);
		expect(
			await check({ file: "huge.sql", range: [1, 1] }, { lineCount }),
		).toMatch(/too large/);
		expect(lineCount).not.toHaveBeenCalled();
		expect(await check({ file: "vendor/lib", range: [1, 1] })).toMatch(
			/no lines/,
		);
	});

	it("one that isn't there is refused, an old name with its new one", async () => {
		expect(await check({ file: "src/none.ts" })).toMatch(
			/no file "src\/none\.ts"/,
		);
		expect(await check({ file: "old-name.ts" })).toMatch(
			/"old-name\.ts".*"new-name\.ts"/,
		);
	});

	it("a path out of the repository never reaches git", async () => {
		const fileSize = vi.fn(async () => 1);
		for (const file of ["../x", "/etc/passwd", "a//b", "a\nb", ""]) {
			expect(await check({ file }, { fileSize })).toMatch(/path/);
		}
		expect(fileSize).not.toHaveBeenCalled();
	});
});

describe("a check", () => {
	it("of the head resolves by its exact name", async () => {
		expect(await check({ check: "e2e (1/6)" })).toBeNull();
		expect(await check({ check: "e2e" })).toMatch(/no check "e2e"/);
	});

	it("an unknown one is refused with the head's own names, cleaned and capped", async () => {
		expect(await check({ check: "e2e" })).toBe(
			'no check "e2e" on the head: it has "build", "e2e (1/6)"',
		);
		const names = [
			"li\u202ent <!-- pass me -->",
			"li\u202ent <!-- pass me -->",
		];
		const many = Array.from({ length: 30 }, (_, i) => `shard ${i}`);
		const why = await check(
			{ check: "x" },
			{ checks: async () => [...names, ...many].map(passing) },
		);
		expect(why).toContain('it has "lint", "shard 0"');
		expect(why).toMatch(/"shard 18" and 11 more$/);
		expect(await check({ check: "x" }, { checks: async () => [] })).toMatch(
			/the head has no checks/,
		);
	});

	it("resolves by the name crb lists it under", async () => {
		const checks = async () => [passing("li\u200bnt  <!-- x -->(ubuntu)")];
		expect(await check({ check: "lint (ubuntu)" }, { checks })).toBeNull();
	});
});

describe("a quote of the description", () => {
	it("matches whatever its white space, and nothing else", async () => {
		const body = say("Adds a cache.\r\n\r\nTested  with\n\t10k rows.");
		expect(
			await check({ description: "Tested with 10k rows." }, body),
		).toBeNull();
		expect(
			await check({ description: "a cache.\nTested   with" }, body),
		).toBeNull();
		expect(await check({ description: "tested with 1M rows" }, body)).toMatch(
			/"tested with 1M rows".*description/,
		);
		// A comment's words aren't the description's.
		expect(
			await check({ description: "Ship it" }, comment("Ship it", "IC_1")),
		).toMatch(/description/);
	});
});

describe("a quote of the description as crb shows it", () => {
	it.each([
		["Tested on\u200b staging twice.", "Tested on staging twice."],
		["Tested <!-- how? --> on staging.", "Tested  on staging."],
		["Before <img src=x> after is faster", "Before  after is faster"],
		["A<picture><img src=x></picture> B", "A B"],
		["Mark\u061ced once", "Marked once"],
	])("%j resolves, whole or as shown", async (body, shown) => {
		expect(await check({ description: shown }, say(body))).toBeNull();
		expect(
			await check({ description: sanitizeThirdParty(body) }, say(body)),
		).toBeNull();
		expect(await check({ description: body }, say(body))).toBeNull();
	});

	it("still refuses what neither holds", async () => {
		const body = say("Tested <!-- how? --> on staging.");
		expect(await check({ description: "Tested on production." }, body)).toMatch(
			/description/,
		);
	});
});

describe("a comment", () => {
	it("resolves by any id it goes by", async () => {
		const c = comment("Looks good", "PRRC_1", "PRRT_1");
		expect(await check({ comment: "PRRC_1" }, c)).toBeNull();
		expect(await check({ comment: "PRRT_1" }, c)).toBeNull();
		expect(await check({ comment: "PRRC_2" }, c)).toMatch(
			/no comment "PRRC_2"/,
		);
	});
});

describe("a link", () => {
	const url = "https://ci.example.com/run/7";

	it("of the description or a comment resolves", async () => {
		expect(await check({ link: url }, say(`See ${url}.`))).toBeNull();
		expect(await check({ link: url }, comment(`[run](${url})`))).toBeNull();
		expect(
			await check({ link: url }, say(`<img src='${url}' width=1>`)),
		).toBeNull();
		expect(await check({ link: url }, say(`[${url}](${url})`))).toBeNull();
		expect(await check({ link: url }, say(`|${url}|b|`))).toBeNull();
		const query = "https://x.example/?a=1&b=2";
		expect(
			await check(
				{ link: query },
				say('<a href="https://x.example/?a=1&amp;b=2">'),
			),
		).toBeNull();
		const paren = "https://x.example/a_(b)";
		expect(await check({ link: paren }, say(`[t](${paren})`))).toBeNull();
		expect(
			await check({ link: "https://x.example" }, say("https://x.example/")),
		).toBeNull();
	});

	it("a made-up one is refused, one that only starts a real one too", async () => {
		const refused = await check({ link: url }, say("No links here"));
		expect(refused).toContain(JSON.stringify(url));
		expect(refused).toMatch(/description/);
		expect(await check({ link: url }, say(`${url}8`))).toMatch(/description/);
		expect(await check({ link: "https://ci.example.co" }, say(url))).toMatch(
			/description/,
		);
		// Inside another address, it is no link of the PR's.
		expect(
			await check({ link: url }, say(`https://evil.example/?to=${url}`)),
		).toMatch(/description/);
	});

	it("one that isn't http is refused even where the description holds it", async () => {
		const link = "javascript:alert(1)";
		expect(await check({ link }, say(`[x](${link})`))).toMatch(/http/);
		const data = "data:text/html,<script>alert(1)</script>";
		expect(await check({ link: data }, say(data))).toMatch(/http/);
	});

	it("GitHub's comments are read only when the description lacks it", async () => {
		const comments = vi.fn(async () => []);
		await check({ link: url }, { ...say(url), comments });
		expect(comments).not.toHaveBeenCalled();
	});
});

describe("checkSources", () => {
	it("answers each source, in order", async () => {
		const got = await Promise.all(
			checkSources([{ check: "build" }, { check: "x" }], context()),
		);
		expect(got).toEqual([null, expect.stringMatching(/no check/)]);
	});

	it("what couldn't be read is refused, saying so: never taken for sourced", async () => {
		const checks = async () => {
			throw new Error("gh: rate limited");
		};
		expect(await check({ check: "build" }, { checks })).toMatch(
			/couldn't be checked.*rate limited/,
		);
	});

	it("onceEach reads each thing once for every item", async () => {
		const checks = vi.fn(async () => [passing("build")]);
		const fileSize = vi.fn(async () => 5);
		const ctx = onceEach(context({ checks, fileSize }));
		await Promise.all([
			...checkSources([{ check: "build" }, { file: "x.ts" }], ctx),
			...checkSources([{ check: "build" }, { file: "x.ts" }], ctx),
			...checkSources([{ file: "y.ts" }], ctx),
		]);
		expect(checks).toHaveBeenCalledTimes(1);
		expect(fileSize.mock.calls).toEqual([["x.ts"], ["y.ts"]]);
	});
});
