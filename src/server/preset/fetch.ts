/*
 * PR presets (CAR-334): load a preset branch from the PR's base repo. Only
 * when about to apply (or to check whether it was rebuilt): one branch,
 * never `refs/crb/*`. Everything read is untrusted (GitDB 18): the name is
 * PRESET_NAME-checked before git sees it, the file is size-checked before
 * it is read, every OID it names must be a parent of the preset commit.
 * Never throws: a failure is the banner's reason.
 */

import {
	PRESET_FILE,
	PRESET_LIMITS,
	type PresetFile,
	parsePresetFile,
	presetOids,
} from "../../shared/preset/file.js";
import { PRESET_NAME } from "../../shared/preset/marker.js";
import { readBlob } from "../catFile.js";
import { fetchBranchOid } from "../clone.js";
import type { CrbConfig } from "../config.js";
import { presetRepos } from "../config.js";
import { runGit } from "../git.js";

export type LoadedPreset =
	| { ok: true; name: string; commit: string; preset: PresetFile }
	| { ok: false; name: string; error: string };

/**
 * Test-only (the `/api/_test/preset` route): extra allowed repos, and a
 * gate `loadPreset` waits on before fetching (a held fetch).
 */
export const presetTestHooks: {
	repos: string[];
	hold: Promise<void> | null;
	release: (() => void) | null;
} = { repos: [], hold: null, release: null };

/** The repos the config (and a test) allow beside the built-in ones. */
export function presetReposExtra(config: CrbConfig): string[] {
	return [...presetRepos(config), ...presetTestHooks.repos];
}

/** Loads preset `name` into the clone at `repo`. */
export async function loadPreset(
	repo: string,
	name: string,
	signal?: AbortSignal,
): Promise<LoadedPreset> {
	const fail = (error: string): LoadedPreset => ({ ok: false, name, error });
	if (!PRESET_NAME.test(name)) return fail("invalid preset name");
	await (presetTestHooks.hold ?? undefined);
	let commit: string | null;
	try {
		commit = await fetchBranchOid(repo, name, signal);
	} catch (error) {
		console.warn(
			`crb: preset ${name}: fetch failed: ${(error as Error).message}`,
		);
		return fail("fetch failed");
	}
	if (commit === null) return fail("preset branch not found");
	try {
		const parents = new Set(
			(await runGit(repo, ["rev-list", "--parents", "-n", "1", commit]))
				.trim()
				.split(/\s+/)
				.slice(1),
		);
		const sizeText = await runGit(
			repo,
			["cat-file", "-s", `${commit}:${PRESET_FILE}`],
			{ allowFailure: true },
		);
		const bytes = Number(sizeText.trim());
		if (sizeText.trim() === "" || !Number.isFinite(bytes)) {
			return fail("no preset file");
		}
		if (bytes > PRESET_LIMITS.fileBytes) return fail("too large");
		const parsed = await parsePresetFile(
			await readBlob(repo, `${commit}:${PRESET_FILE}`, signal),
		);
		if ("error" in parsed) return fail(parsed.error);
		const missing = presetOids(parsed.preset).find((o) => !parents.has(o));
		if (missing) return fail(`commit ${missing.slice(0, 7)} not found`);
		return { ok: true, name, commit, preset: parsed.preset };
	} catch (error) {
		console.warn(
			`crb: preset ${name}: read failed: ${(error as Error).message}`,
		);
		return fail("fetch failed");
	}
}
