/*
 * PR presets (CAR-334): what an open does with a PR's preset marker, and
 * the banner's facts. A marker counts only on an allowed repo, on the PR's
 * own review (never `--as-of`, `--head` or an old review) while it is open;
 * then a reviewer with no patch set gets the preset applied, and anyone
 * else only reads the tags. Never throws: a preset that can't load opens a
 * plain review that says why.
 */
import {
	type PresetMarker,
	presetAllowed,
} from "../../shared/preset/marker.js";
import type { PresetInfo } from "../../shared/types.js";
import { phase } from "../activity.js";
import { readConfig } from "../config.js";
import type { ReviewService } from "../review/reviews.js";
import { applyPreset } from "./apply.js";
import { type LoadedPreset, loadPreset, presetReposExtra } from "./fetch.js";
import { readPresetNote, writePresetNote } from "./note.js";
import { presetTags } from "./status.js";

/** Whether an open of this PR looks at its marker at all. */
export async function presetApplies(input: {
	marker: PresetMarker | undefined;
	owner: string;
	repo: string;
	open: boolean;
	ownView: boolean;
}): Promise<boolean> {
	if (!input.marker || !input.open || !input.ownView) return false;
	const { config } = await readConfig();
	return presetAllowed(input.owner, input.repo, presetReposExtra(config));
}

const caseOf = (marker: PresetMarker) =>
	"name" in marker ? marker.name.slice("crb-preset/".length) : "";

export interface PresetContext {
	repo: string;
	reviews: ReviewService;
	reviewId: string;
	viewer: string;
	baseBranch: string;
	signal?: AbortSignal;
}

const errorInfo = (name: string, error: string): PresetInfo => ({
	name,
	state: "error",
	commit: null,
	appliedAt: null,
	patchsets: null,
	changed: false,
	updated: null,
	dropped: [],
	error,
	otherReviewers: false,
});

/**
 * Loads and applies `marker`'s preset when the reviewer has no patch set.
 * An error answer when it couldn't load or apply (nothing written then);
 * null after a write (read the facts with presetFacts).
 */
export async function applyOnOpen(
	ctx: PresetContext,
	marker: PresetMarker,
	progress: (message: string) => void = () => {},
): Promise<PresetInfo | null> {
	if (!("name" in marker)) return errorInfo("", "invalid preset name");
	const name = caseOf(marker);
	if ((await ctx.reviews.getPatchsets(ctx.reviewId, ctx.viewer)).patchset) {
		return null;
	}
	progress("applying preset…");
	return phase("crb: preset", {}, async () => {
		const loaded: LoadedPreset = await loadPreset(
			ctx.repo,
			marker.name,
			ctx.signal,
		);
		if (!loaded.ok) return errorInfo(name, loaded.error);
		const result = await applyPreset(ctx, loaded);
		if (result.applied > 0) {
			await writePresetNote(ctx.reviewId, ctx.viewer, {
				dropped: result.dropped,
			}).catch(() => {});
		}
		if (result.stopped === "failed" && result.applied === 0) {
			return errorInfo(name, result.error ?? "couldn't apply");
		}
		return null;
	});
}

/** The banner's facts from the reviewer's tags (`updated` left unknown). */
export async function presetFacts(
	ctx: Pick<PresetContext, "reviews" | "reviewId" | "viewer">,
	marker: PresetMarker,
): Promise<PresetInfo> {
	if (!("name" in marker)) return errorInfo("", "invalid preset name");
	const name = caseOf(marker);
	const [events, note, reviewers] = await Promise.all([
		ctx.reviews.progressEvents(ctx.reviewId, ctx.viewer),
		readPresetNote(ctx.reviewId, ctx.viewer).catch(() => null),
		ctx.reviews.reviewersWithProgress(ctx.reviewId).catch(() => []),
	]);
	const tags = presetTags(events, ctx.viewer);
	const otherReviewers = reviewers.some((r) => r !== ctx.viewer);
	if (tags.tag === null) {
		return {
			...errorInfo(name, ""),
			state: "available",
			error: null,
			updated: false,
			otherReviewers,
		};
	}
	return {
		name,
		state: "applied",
		commit: tags.tag.slice(tags.tag.lastIndexOf("@") + 1),
		appliedAt: tags.appliedAt,
		patchsets: { applied: tags.applied, of: tags.of },
		changed: tags.changed,
		updated: null,
		dropped: note?.dropped ?? [],
		error: null,
		otherReviewers,
	};
}
