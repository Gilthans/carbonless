/*
 * A gallery or scratch case as a PR preset (CAR-334): the preset file the
 * case's built commits make, its marker for the PR body, and a check that
 * every mark and triage applies before the case is pushed.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeCatFiles } from "../../src/server/catFile.js";
import { applyPreset } from "../../src/server/preset/apply.js";
import type { PresetSources } from "../../src/server/preset/sources.js";
import { RefStore } from "../../src/server/review/refStore.js";
import { ReviewService } from "../../src/server/review/reviews.js";
import { treeReads } from "../../src/server/triage/sourceReads.js";
import { holdsLink } from "../../src/server/triage/sources.js";
import type { DroppedMark, PresetFile } from "../../src/shared/preset/file.js";
import type { Source } from "../../src/shared/triage.js";
import { type CaseDef, cleanGitEnv, fillBody, pushPlan } from "./case.js";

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
 * The body the case's PR will have, marker included (without it no one gets
 * the preset): the case's own, or `kept`, the one an open PR has.
 */
export const prBody = (
	def: CaseDef,
	heads: readonly string[],
	kept: string | null,
): string => withMarker(kept ?? fillBody(def.body, heads), presetMarker(def));

/**
 * The preset of `def` as built: `built[i]` is patch set i+1's head and the
 * base branch's tip when it was pushed. `upto`: patch sets 1…N, PS N's
 * marks and triage left out (as pushPlan leaves them for the walk by hand).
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
			return {
				head: b.head,
				base: b.base,
				marks: push.marks,
				...(push.triage ? { triage: push.triage } : {}),
			};
		}),
	};
}

/** Every source the file's triages cite. */
const sourcesOf = (file: PresetFile): { patchset: number; source: Source }[] =>
	file.patchsets.flatMap(({ triage }, i) =>
		triage
			? [
					...triage.analysis.value,
					...triage.analysis.safety,
					...(triage.analysis.previousAsks ?? []),
				].flatMap(({ sources }) =>
					sources.map((source) => ({ patchset: i + 1, source })),
				)
			: [],
	);

/**
 * The sources only GitHub can vouch for, a line each: a check, a comment,
 * an artifact, and a link `body` doesn't have (a comment may). Nothing here
 * can check them before the push, so they are the author's to look at once
 * the PR is open (crb's banner names one that isn't there).
 */
export const uncheckedSources = (file: PresetFile, body: string): string[] =>
	sourcesOf(file).flatMap(({ patchset, source }) =>
		"check" in source ||
		"comment" in source ||
		"artifact" in source ||
		("link" in source && !holdsLink(body, source.link))
			? [`PS${patchset} ${JSON.stringify(source)}`]
			: [],
	);

/**
 * The sources of `file`'s triages as crb will look them up once the PR is
 * there: files in the case's own commits, quotes in its `body`.
 * What only GitHub has is taken as there (uncheckedSources lists it).
 */
const caseSources = (
	repo: string,
	file: PresetFile,
	body: string,
): PresetSources => {
	const all = sourcesOf(file).map((s) => s.source);
	return {
		at: (on) => ({
			...on,
			...treeReads(repo, on.head),
			artifacts: async () =>
				all.flatMap((s) =>
					"artifact" in s
						? (["base", "head"] as const).map((side) => ({
								path: s.artifact,
								side,
								commit: on[side],
							}))
						: [],
				),
			checks: async () =>
				all.flatMap((s) =>
					"check" in s ? [{ name: s.check, status: "passing" as const }] : [],
				),
			description: async () => body,
			comments: async () =>
				all.flatMap((s) =>
					"comment" in s
						? [{ ids: [s.comment], body: "" }]
						: "link" in s
							? [{ ids: [], body: s.link }]
							: [],
				),
		}),
		close: async () => {},
	};
};

/**
 * The marks and triages of `file` that wouldn't apply to the commits in the
 * git dir `repoDir`, found by applying it, as crb would on a first open, in
 * a throwaway shared clone with a scratch reviewer (nothing of `repoDir`
 * changes). `body`: the PR's, which a triage may quote. None: the case
 * applies whole.
 */
export async function checkPreset(
	repoDir: string,
	file: PresetFile,
	baseBranch: string,
	body = "",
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
			{
				repo: scratch,
				reviews,
				reviewId,
				viewer: "preset-check",
				baseBranch,
				sources: () => caseSources(scratch, file, body),
			},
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
