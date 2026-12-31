/*
 * PR presets (CAR-334): what a reviewer's progress events say about the
 * preset: the `details.preset` tags its writes carry, and whether the
 * reviewer changed anything since (the banner's facts). Read from events,
 * not coverage: any untagged mark event counts as a change, even one that
 * restores the same state (a needless Reset is harmless; a missed change
 * isn't). The triage's events (CAR-604) count the same way: an analysis,
 * an edit, a decision or a path of theirs, but not a request alone.
 */
import { type CrbEvent, isTriageEvent } from "../review/events.js";

/** A preset's tag: `<case>@<preset commit, 7 hex>`. */
export const presetTag = (name: string, commit: string) =>
	`${name.slice("crb-preset/".length)}@${commit.slice(0, 7)}`;

export interface PresetTags {
	/** The newest tagged patch set start's tag; null: none. */
	tag: string | null;
	/** That start's `presetPatchsets`: the preset's count. */
	of: number;
	/** Tagged patch set starts. */
	applied: number;
	/** When the first tagged event was written (ms); null: none. */
	appliedAt: number | null;
	/** The reviewer marked, or started a patch set, without the preset. */
	changed: boolean;
	/** Any patch set at all. */
	started: boolean;
}

const MARKS = new Set([
	"line-marks",
	"since-lines-state",
	"cluster-state",
	"lines-state",
]);

const TRIAGE_CHANGES = new Set([
	"triage-set",
	"triage-edit",
	"triage-suggestion",
	"triage-path",
]);

/** The preset an event was written from; null: none. */
export const presetTagOf = (e: CrbEvent): string | null => {
	const t = e.details?.preset;
	return typeof t === "string" ? t : null;
};

/** The preset facts of `slug`'s progress `events`. */
export function presetTags(
	events: readonly CrbEvent[],
	slug: string,
): PresetTags {
	const out: PresetTags = {
		tag: null,
		of: 0,
		applied: 0,
		appliedAt: null,
		changed: false,
		started: false,
	};
	for (const e of events) {
		const tag = presetTagOf(e);
		if (tag !== null && out.appliedAt === null) out.appliedAt = e.ts;
		if (e.type === "patchset-started") {
			out.started = true;
			if (tag !== null) {
				out.tag = tag;
				out.applied += 1;
				const of = e.details?.presetPatchsets;
				out.of = typeof of === "number" ? of : out.applied;
			} else if (out.tag !== null) out.changed = true;
		} else if (MARKS.has(e.type) && tag === null && e.actor === slug) {
			out.changed = true;
		}
	}
	return out;
}

/** Whether `slug`'s triage `events` hold a change the preset didn't make. */
export const triageChanged = (
	events: readonly CrbEvent[],
	slug: string,
): boolean =>
	events.some(
		(e) =>
			isTriageEvent(e) &&
			TRIAGE_CHANGES.has(e.type) &&
			presetTagOf(e) === null &&
			e.actor === slug,
	);
