/*
 * A gallery or scratch case as a PR preset (CAR-334): the preset file the
 * case's built commits make, its marker for the PR body, and a check that
 * every mark applies before the case is pushed.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeCatFiles } from "../../src/server/catFile.js";
import { applyPreset } from "../../src/server/preset/apply.js";
import { RefStore } from "../../src/server/review/refStore.js";
import { ReviewService } from "../../src/server/review/reviews.js";
import type { DroppedMark, PresetFile } from "../../src/shared/preset/file.js";
import { type CaseDef, cleanGitEnv, type Files, pushPlan } from "./case.js";

/** Runs git in a case's bare clone: `env` added, `input` on stdin; its output trimmed. */
export type GitRun = (
	args: string[],
	env?: Record<string, string>,
	input?: string,
) => string;

/**
 * The tree of `parent` (none: empty) with `files` written on it, built in
 * the private index `index` of a bare clone (no work tree): gallery-case's
 * commits and the preset test's are made by this one function.
 */
export function writeTree(
	git: GitRun,
	index: string,
	parent: string | null,
	files: Files,
): string {
	const env = { GIT_INDEX_FILE: index };
	git(parent ? ["read-tree", parent] : ["read-tree", "--empty"], env);
	for (const [path, content] of Object.entries(files)) {
		if (content === null) {
			// --force-remove needs a work tree, which a bare clone hasn't:
			// mode 0 in --index-info removes the entry without one.
			git(
				["update-index", "--index-info"],
				env,
				`0 ${"0".repeat(40)}\t${path}\n`,
			);
			continue;
		}
		const blob = git(["hash-object", "-w", "--stdin"], {}, content);
		git(
			["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`],
			env,
		);
	}
	return git(["write-tree"], env);
}

/** The marker a case's PR body carries. */
export const presetMarker = (def: CaseDef): string =>
	`<!-- crb-preset: crb-preset/${def.name} -->`;

/**
 * `body` with `marker` as its preset marker: an existing marker (the
 * first, which crb reads) replaced, else the marker put first.
 */
export function withMarker(body: string, marker: string): string {
	const at = /<!--\s*crb-preset:[^>]{0,200}-->/.exec(body);
	if (at) {
		return at[0] === marker
			? body
			: body.slice(0, at.index) + marker + body.slice(at.index + at[0].length);
	}
	return `${marker}\n\n${body}`;
}

/**
 * The preset of `def` as built: `built[i]` is patch set i+1's head and the
 * base branch's tip when it was pushed. `upto`: patch sets 1…N, PS N's
 * marks left out (as pushPlan leaves them for the walk by hand).
 */
export function presetFile(
	def: CaseDef,
	built: readonly { head: string; base: string }[],
	upto?: number,
): PresetFile {
	const plan = pushPlan(def, upto);
	if (built.length < plan.length) {
		throw new Error(`${plan.length} patch sets planned, ${built.length} built`);
	}
	return {
		v: 1,
		patchsets: plan.map((push, i) => {
			const b = built[i] as { head: string; base: string };
			return { head: b.head, base: b.base, marks: push.marks };
		}),
	};
}

/**
 * The marks of `file` that wouldn't apply to the commits in the git dir
 * `repoDir`, found by applying it, as crb would on a first open, in a
 * throwaway shared clone with a scratch reviewer (nothing of `repoDir`
 * changes). None: the case applies whole.
 */
export async function checkPreset(
	repoDir: string,
	file: PresetFile,
	baseBranch: string,
): Promise<DroppedMark[]> {
	const dir = mkdtempSync(join(tmpdir(), "crb-preset-check-"));
	// crb's git children don't hold a CLI's process open between reads
	// (they are a server's); this does, until the check ends.
	const alive = setInterval(() => {}, 60_000);
	try {
		const scratch = join(dir, "check.git");
		execFileSync(
			"git",
			["clone", "--quiet", "--bare", "--shared", repoDir, scratch],
			{ stdio: ["ignore", "ignore", "inherit"], env: cleanGitEnv(process.env) },
		);
		const reviews = new ReviewService(new RefStore(scratch));
		const pr = {
			owner: "gallery",
			repo: "check",
			number: 1,
			url: "https://github.com/gallery/check/pull/1",
			baseBranch,
			headBranch: "case",
			headRepo: "gallery/check",
		};
		const reviewId = await reviews.findOrCreateReview(pr, "preset-check");
		const result = await applyPreset(
			{ repo: scratch, reviews, reviewId, viewer: "preset-check", baseBranch },
			{
				ok: true,
				name: "crb-preset/check",
				commit: "0".repeat(40),
				preset: file,
			},
		);
		if (result.stopped !== null) {
			return [
				...result.dropped,
				{
					patchset: result.applied + 1,
					file: null,
					line: null,
					why: result.error ?? `stopped: ${result.stopped}`,
				},
			];
		}
		return result.dropped;
	} finally {
		// Its cat-file processes end too (they don't keep a CLI alive).
		await closeCatFiles();
		rmSync(dir, { recursive: true, force: true });
		clearInterval(alive);
	}
}
