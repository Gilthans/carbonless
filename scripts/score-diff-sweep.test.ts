import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../test/git-fixture";
import { replayCorpus } from "./score-diff";
import { buildSweep } from "./score-diff-sweep";

// Real git: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** A pairing-corpus.mjs directory of two PRs, the first with a ps1. */
function corpusDir(root: string) {
	const put = (path: string, text: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const one = "go/acme__tool__1";
	put(
		`${one}/meta.json`,
		JSON.stringify({
			lang: "go",
			repo: "acme/tool",
			number: 1,
			ps1: "abc",
			files: [
				{ path: "a.go", previous: null },
				{ path: "b.go", previous: null },
				{ path: "c.go", previous: "old.go" },
			],
		}),
	);
	put(`${one}/base/a.go`, "a\nb\nc\n");
	put(`${one}/ps1/a.go`, "a\nB\nc\n");
	put(`${one}/head/a.go`, "a\nBB\nc\n");
	// Not read at ps1: a full diff only.
	put(`${one}/base/b.go`, "x\n");
	put(`${one}/head/b.go`, "y\n");
	// Unchanged since ps1: a full diff only.
	put(`${one}/base/old.go`, "p\n");
	put(`${one}/ps1/c.go`, "q\n");
	put(`${one}/head/c.go`, "q\n");
	const two = "rust/acme__crate__2";
	put(
		`${two}/meta.json`,
		JSON.stringify({
			lang: "rust",
			repo: "acme/crate",
			number: 2,
			files: [{ path: "src/lib.rs", previous: null }],
		}),
	);
	put(`${two}/base/src/lib.rs`, "fn a() {}\n");
	put(`${two}/head/src/lib.rs`, "fn a() { b() }\n");
}

describe("score-diff-sweep", () => {
	let root: string;
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "score-diff-sweep-"));
		corpusDir(join(root, "data"));
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	it("builds one history per PR and a case per file and view, which replay", async () => {
		const out = join(root, "out");
		mkdirSync(out);
		const corpus = buildSweep(join(root, "data"), out);
		expect(corpus.cases.map((c) => c.id)).toEqual([
			"go/acme__tool__1/a.go/full",
			"go/acme__tool__1/a.go/since-all",
			"go/acme__tool__1/a.go/since-none",
			"go/acme__tool__1/b.go/full",
			"go/acme__tool__1/c.go/full",
			"rust/acme__crate__2/src/lib.rs/full",
		]);
		const run = await replayCorpus(corpus, join(out, "repo"));
		expect(run.cases.map((c) => c.error)).toEqual(
			corpus.cases.map(() => undefined),
		);
		const views = (id: string) =>
			run.cases.find((c) => c.id === id)?.views ?? {};
		expect(
			views("go/acme__tool__1/a.go/since-none")["since/nows/uni"],
		).toContain("-    2     │ ⟦B⟧");
		expect(views("go/acme__tool__1/b.go/full")["full/nows/uni"]).toContain(
			"+        1 │ ⟦y⟧",
		);
		expect(views("go/acme__tool__1/c.go/full")["full/nows/uni"]).toContain(
			"+        1 │ q",
		);
		expect(
			views("rust/acme__crate__2/src/lib.rs/full")["full/nows/uni"],
		).toContain("fn a() {⟦ b() ⟧}");
	});
});
