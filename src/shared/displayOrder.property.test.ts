import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { buildSnapshot, loadFileHunks } from "../server/diff/snapshot";
import { hunkView } from "../web/files/whitespace";
import type { LayoutRow } from "./displayOrder";
import { orderedRows } from "./displayOrder";

type Op = "keep" | "edit" | "indent" | "drop" | "insert";
const opArb = fc.constantFrom<Op>(
	"keep",
	"keep",
	"keep",
	"edit",
	"edit",
	"indent",
	"drop",
	"insert",
);
const BASE = Array.from({ length: 30 }, (_, i) => `line ${i + 1} body`);

function apply(ops: Op[]): string {
	const out: string[] = [];
	BASE.forEach((text, i) => {
		switch (ops[i] ?? "keep") {
			case "keep":
				out.push(text);
				break;
			case "edit":
				out.push(`${text} edited`);
				break;
			case "indent":
				out.push(`\t${text}`);
				break;
			case "drop":
				break;
			case "insert":
				out.push(text, `fresh ${i} a`, `fresh ${i} b`);
				break;
		}
	});
	return out.map((l) => `${l}\n`).join("");
}

let repo: string;
const git = (args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv({
			GIT_AUTHOR_NAME: "a",
			GIT_AUTHOR_EMAIL: "a@example.com",
			GIT_COMMITTER_NAME: "a",
			GIT_COMMITTER_EMAIL: "a@example.com",
		}),
		input,
	}).trim();

const commit = (content: string): string => {
	const blob = git(["hash-object", "-w", "--stdin"], content);
	const tree = git(["mktree"], `100644 blob ${blob}\tf.txt\n`);
	return git(["commit-tree", tree, "-m", "c"], "");
};

beforeAll(() => {
	repo = mkdtempSync(join(tmpdir(), "crb-order-"));
	git(["init", "--quiet", "--initial-branch=main"]);
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

vi.setConfig({ ...GIT_TEST_TIMEOUTS, testTimeout: 240_000 });

describe("orderedRows equals the page's order", () => {
	it("for random files", async () => {
		const base = commit(apply([]));
		await fc.assert(
			fc.asyncProperty(
				fc.array(opArb, { minLength: 30, maxLength: 30 }),
				async (ops) => {
					const head = commit(apply(ops));
					const snap = await buildSnapshot(repo, base, head);
					for (let i = 0; i < snap.files.length; i++) {
						const file = snap.files[i];
						if (!file) continue;
						const { hunks } = await loadFileHunks(repo, snap, i, {
							headings: false,
						});
						const expected: LayoutRow[] = hunks.flatMap((h) =>
							hunkView(h.lines, false)
								.runs.filter((r) => r.key !== undefined)
								.flatMap((r) => r.rows)
								.map((row) => {
									const l = (
										row as {
											line: { kind: string; oldNo?: number; newNo?: number };
										}
									).line;
									return l.kind === "del"
										? (["o", l.oldNo as number] as const)
										: (["n", l.newNo as number] as const);
								}),
						);
						expect(orderedRows(file.clusters).rows).toEqual(expected);
					}
				},
			),
			{ numRuns: 300 },
		);
	});
});
