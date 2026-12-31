/*
 * PR presets (CAR-334): the marks, and the patch sets' triages (CAR-604),
 * a preset couldn't apply, for the banner.
 * Not in git (the tags say what applied; this says what didn't): one small
 * JSON file per review under the state directory
 * (`$XDG_STATE_HOME/carbonless/preset/<review-id>.json`, reviewer → list),
 * pruned with the seen notes (diskCaches.ts). A note that can't be read is
 * none.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DroppedMark } from "../../shared/preset/file.js";
import { unhidden } from "../../shared/text.js";
import { writeFileAtomic } from "../atomicFile.js";
import { stateDir } from "../paths.js";
import { checkReviewId } from "../review/reviews.js";

/** At most this many dropped marks are kept per reviewer. */
export const NOTE_MAX = 200;

/** The first NOTE_MAX of `dropped`, never a triage left out for a mark. */
function kept(dropped: readonly DroppedMark[]): DroppedMark[] {
	if (dropped.length <= NOTE_MAX) return [...dropped];
	const triages = dropped.filter((d) => d.triage);
	const marks = dropped.filter((d) => !d.triage);
	return [...triages, ...marks].slice(0, NOTE_MAX);
}

export const presetNoteDir = (): string => join(stateDir(), "preset");

const notePath = (reviewId: string) => {
	checkReviewId(reviewId);
	return join(presetNoteDir(), `${reviewId}.json`);
};

/** A text as the banner shows it: a dropped mark's quotes the preset's own. */
const str = (v: unknown, max: number): string | null =>
	typeof v === "string" ? unhidden(v, max) : null;

async function readAll(
	reviewId: string,
): Promise<Record<string, { dropped: DroppedMark[]; failedAt?: number }>> {
	try {
		const v = JSON.parse(await readFile(notePath(reviewId), "utf8"));
		return typeof v === "object" && v !== null && !Array.isArray(v) ? v : {};
	} catch {
		return {};
	}
}

/** The reviewer's dropped marks of the review, or null when none was noted. */
export async function readPresetNote(
	reviewId: string,
	slug: string,
): Promise<{ dropped: DroppedMark[]; failedAt?: number } | null> {
	notePath(reviewId); // A bad review id throws before any read.
	const all = await readAll(reviewId);
	const own = Object.hasOwn(all, slug) ? all[slug] : undefined;
	if (!own || !Array.isArray(own.dropped)) return null;
	const dropped: DroppedMark[] = [];
	for (const d of own.dropped.slice(0, NOTE_MAX)) {
		if (typeof d !== "object" || d === null) continue;
		const r = d as unknown as Record<string, unknown>;
		const why = str(r.why, 500);
		if (!Number.isSafeInteger(r.patchset) || why === null) continue;
		dropped.push({
			...(r.triage === true ? { triage: true as const } : {}),
			patchset: r.patchset as number,
			file: str(r.file, 1000),
			line: str(r.line, 1000),
			why,
		});
	}
	const failedAt = own.failedAt;
	return {
		dropped,
		...(Number.isSafeInteger(failedAt) && (failedAt as number) > 0
			? { failedAt: failedAt as number }
			: {}),
	};
}

/** Records the reviewer's dropped marks (replacing theirs; others' kept). */
export async function writePresetNote(
	reviewId: string,
	slug: string,
	note: { dropped: DroppedMark[]; failedAt?: number },
): Promise<void> {
	const path = notePath(reviewId);
	const all = await readAll(reviewId);
	all[slug] = {
		dropped: kept(note.dropped),
		...(note.failedAt !== undefined ? { failedAt: note.failedAt } : {}),
	};
	await writeFileAtomic(path, `${JSON.stringify(all)}\n`);
}
