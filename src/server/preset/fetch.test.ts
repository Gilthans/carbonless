import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
	testGitEnv,
} from "../../../test/git-fixture.js";
import { countSpawns } from "../../../test/spawn-count.js";
import * as catFile from "../catFile.js";
import { closeCatFiles } from "../catFile.js";
import { fetchBranchOid, lsRemoteBranch } from "../clone.js";
import { loadPreset } from "./fetch.js";

vi.setConfig(GIT_TEST_TIMEOUTS);

let origin: GitFixture;
let clone: { path: string; cleanup: () => void };
const git = (cwd: string, args: string[], input?: string) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: testGitEnv(),
		...(input === undefined ? {} : { input }),
	}).trim();

/** A preset commit on `crb-preset/<name>` in origin: one file, these parents. */
function presetBranch(name: string, text: string, parents: string[]): string {
	const blob = git(origin.path, ["hash-object", "-w", "--stdin"], text);
	const tree = git(
		origin.path,
		["mktree"],
		`100644 blob ${blob}\tcrb-preset.json\n`,
	);
	const commit = git(origin.path, [
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"commit-tree",
		tree,
		...parents.flatMap((p) => ["-p", p]),
		"-m",
		"preset",
	]);
	git(origin.path, ["update-ref", `refs/heads/crb-preset/${name}`, commit]);
	return commit;
}

const file = (head: string, base: string) =>
	JSON.stringify({ v: 1, patchsets: [{ head, base, marks: [] }] });

beforeEach(() => {
	origin = createGitFixture([
		{ message: "base", files: { "a.txt": "a\n" } },
		{ message: "head", files: { "a.txt": "a\nb\n" } },
		{ message: "other", files: { "a.txt": "a\nc\n" } },
	]);
	clone = createBareRepo();
	git(clone.path, ["remote", "add", "origin", origin.path]);
});
afterEach(async () => {
	await closeCatFiles();
	vi.restoreAllMocks();
	clone.cleanup();
	origin.cleanup();
});

describe("loadPreset", () => {
	it("loads a good preset with every commit it names", async () => {
		const [base, head] = origin.shas as [string, string];
		const commit = presetBranch("good", file(head, base), [head, base]);
		const loaded = await loadPreset(clone.path, "crb-preset/good");
		expect(loaded).toEqual({
			ok: true,
			name: "crb-preset/good",
			commit,
			preset: { v: 1, patchsets: [{ head, base, marks: [] }] },
		});
		// The named commits came with it.
		expect(git(clone.path, ["cat-file", "-t", head])).toBe("commit");
	});

	it("says the branch isn't there", async () => {
		expect(await loadPreset(clone.path, "crb-preset/gone")).toEqual({
			ok: false,
			name: "crb-preset/gone",
			error: "preset branch not found",
		});
	});

	it("refuses a named commit that isn't a parent (fails without the parent check)", async () => {
		const [base, head, other] = origin.shas as [string, string, string];
		// `other` is in the clone too (a parent of head? no: fetched by the
		// preset's own parents), but the preset commit doesn't pin it.
		presetBranch("loose", file(other, base), [head, base]);
		expect(await loadPreset(clone.path, "crb-preset/loose")).toEqual({
			ok: false,
			name: "crb-preset/loose",
			error: `commit ${other.slice(0, 7)} not found`,
		});
	});

	it("refuses a file over 256 KiB without reading it", async () => {
		const [base, head] = origin.shas as [string, string];
		presetBranch("big", " ".repeat(257 * 1024), [head, base]);
		const read = vi.spyOn(catFile, "readBlob");
		expect(await loadPreset(clone.path, "crb-preset/big")).toMatchObject({
			ok: false,
			error: "too large",
		});
		expect(read).not.toHaveBeenCalled();
	});

	it("refuses a file that doesn't parse, whole", async () => {
		const [base, head] = origin.shas as [string, string];
		presetBranch("v2", JSON.stringify({ v: 2, patchsets: [] }), [head, base]);
		expect(await loadPreset(clone.path, "crb-preset/v2")).toMatchObject({
			ok: false,
			error: "unknown format",
		});
	});

	it("an aborted signal is a failed fetch, not a hang", async () => {
		const [base, head] = origin.shas as [string, string];
		presetBranch("stop", file(head, base), [head, base]);
		const stop = new AbortController();
		stop.abort();
		expect(
			await loadPreset(clone.path, "crb-preset/stop", stop.signal),
		).toMatchObject({ ok: false, error: "fetch failed" });
	});
});

describe("preset branch names never reach git unchecked", () => {
	it.each(["crb-preset/../../x", "--upload-pack=x", "refs/heads/main"])(
		"%s is refused without spawning git",
		async (name) => {
			const spawns = countSpawns();
			try {
				await expect(fetchBranchOid(clone.path, name)).rejects.toThrow(
					"not a preset branch",
				);
				await expect(lsRemoteBranch(clone.path, name)).rejects.toThrow(
					"not a preset branch",
				);
				expect((await loadPreset(clone.path, name)).ok).toBe(false);
			} finally {
				spawns.stop();
			}
			expect(spawns.calls).toEqual([]);
		},
	);
});
