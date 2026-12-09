/*
 * PR presets (CAR-334): the marker in a PR's body that names a preset
 * branch, and the repos where a marker counts. The body is untrusted (GitDB
 * 18): the captured name is checked against PRESET_NAME, and nothing else of
 * the body is used.
 */

/** A preset branch's name: `crb-preset/<case>`. */
export const PRESET_NAME = /^crb-preset\/[a-z0-9][a-z0-9-]{0,62}$/;

export type PresetMarker = { name: string } | { invalid: true };

/** One HTML comment `<!-- crb-preset: … -->`, the first in the body. */
const MARKER = /<!--\s*crb-preset:([^>]{0,200})-->/;

/** The body's first marker: its name, or invalid; null without one. */
export function parsePresetMarker(
	body: string | null | undefined,
): PresetMarker | null {
	if (typeof body !== "string") return null;
	const m = MARKER.exec(body);
	if (!m) return null;
	const name = (m[1] ?? "").trim();
	return PRESET_NAME.test(name) ? { name } : { invalid: true };
}

/** The owner's playground repos: presets apply there without any config. */
const BUILT_IN_PRESET_REPOS: readonly string[] = Object.freeze([
	"gilthans/carbonless-gallery",
	"gilthans/carbonless-scratch",
]);

/**
 * Whether a marker on `owner/repo` counts: a built-in playground or one of
 * `extra` (the reviewer's own config, lowercased). Never from a repo or PR.
 */
export function presetAllowed(
	owner: string,
	repo: string,
	extra: readonly string[],
): boolean {
	const key = `${owner}/${repo}`.toLowerCase();
	return (
		BUILT_IN_PRESET_REPOS.includes(key) ||
		extra.some((r) => r.toLowerCase() === key)
	);
}

/**
 * The banner's line on a review that holds a preset's marks, word for word
 * (the owner, 2026-12-07).
 */
export const GALLERY_TEXT =
	"This is a gallery PR, with simulated actions. No actions can be made on your behalf in other places.";
