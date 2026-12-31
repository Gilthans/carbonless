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
import { RefStore } from "../review/refStore.js";
import type { ReviewService } from "../review/reviews.js";
import { TriageStore } from "../triage/store.js";
import { type ApplyResult, applyPreset, presetApplying } from "./apply.js";
import { type LoadedPreset, loadPreset, presetReposExtra } from "./fetch.js";
import { readPresetNote, writePresetNote } from "./note.js";
import type { PresetSources } from "./sources.js";
import { presetTags, triageChanged } from "./status.js";

/**
 * Whether an open of this PR acts on its marker: the PR is open, the view
 * is the PR's own review with writes on, the repo is allowed and the head
 * isn't a fork's (a fork's PR can't name the owner's preset).
 */
export async function presetApplies(input: {
	marker: PresetMarker | undefined;
	owner: string;
	repo: string;
	/** The head branch's owner/repo; null: its repository is gone (a deleted fork). */
	headRepo?: string | null;
	open: boolean;
	ownView: boolean;
}): Promise<boolean> {
	if (!input.marker || !input.open || !input.ownView) return false;
	// A fork's head lives under another owner (GitHub forks into another
	// account only): its body is the fork author's, never the repo's.
	// A deleted fork: whose it was can't be told, so it never counts.
	if (input.headRepo === null) return false;
	const headOwner = input.headRepo?.split("/")[0];
	if (
		headOwner !== undefined &&
		headOwner.toLowerCase() !== input.owner.toLowerCase()
	) {
		return false;
	}
	return repoAllows(input);
}

async function repoAllows(pr: {
	owner: string;
	repo: string;
}): Promise<boolean> {
	const { config } = await readConfig();
	return presetAllowed(pr.owner, pr.repo, presetReposExtra(config));
}

/**
 * Whether an open of this review may still write a preset's triage
 * (CAR-604): its repo allows presets and the reviewer has no patch set yet,
 * or one is being applied now. Whether the PR names one only the open
 * knows, so what the triage ref says until then may be about to change.
 */
export async function presetMayApply(
	ctx: Pick<PresetContext, "reviews" | "reviewId" | "viewer">,
	pr: { owner: string; repo: string },
): Promise<boolean> {
	if (!(await repoAllows(pr))) return false;
	const { patchset } = await ctx.reviews.getPatchsets(ctx.reviewId, ctx.viewer);
	return !patchset || presetApplying(ctx.reviewId);
}

const caseOf = (marker: PresetMarker) =>
	"name" in marker ? marker.name.slice("crb-preset/".length) : "";

export interface PresetContext {
	repo: string;
	reviews: ReviewService;
	reviewId: string;
	viewer: string;
	baseBranch: string;
	/** ApplyContext's. */
	sources: () => PresetSources;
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
	actions: true,
	replacedBy: null,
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
		await notePresetResult(ctx.reviewId, ctx.viewer, result);
		if (result.stopped === "failed" && result.applied === 0) {
			return errorInfo(name, result.error ?? "couldn't apply");
		}
		return null;
	});
}

/**
 * Notes what a written apply couldn't do: its dropped marks, and the
 * patch set a failure stopped in (its marks only part written).
 */
export async function notePresetResult(
	reviewId: string,
	viewer: string,
	result: ApplyResult,
): Promise<void> {
	if (result.applied === 0) return;
	await writePresetNote(reviewId, viewer, {
		dropped: result.dropped,
		// Only a failure inside a patch set's marks leaves it in part: one
		// before a start leaves every started patch set whole.
		...(result.stopped === "failed" && result.failedInMarks
			? { failedAt: result.applied }
			: {}),
	}).catch(() => {});
}

/** Whether the reviewer changed the triage since a preset; unreadable, a needless Reset is offered. */
const ownTriage = ({
	repo,
	reviewId,
	viewer,
}: Pick<PresetContext, "repo" | "reviewId" | "viewer">): Promise<boolean> =>
	new TriageStore(new RefStore(repo), reviewId, viewer).events().then(
		(events) => triageChanged(events, viewer),
		() => true,
	);

/**
 * The banner's facts from the reviewer's tags (`updated` left unknown);
 * with no tag, from the marker ("available"), or null when there is
 * neither: the tags telegraph a preset whatever the marker, the PR's state
 * or the config say now (principle 2's approved departure rests on it).
 */
export async function presetFacts(
	ctx: Pick<PresetContext, "repo" | "reviews" | "reviewId" | "viewer">,
	marker: PresetMarker | null,
	actions = marker !== null,
): Promise<PresetInfo | null> {
	const tags = presetTags(
		await ctx.reviews.progressEvents(ctx.reviewId, ctx.viewer),
		ctx.viewer,
	);
	// Nothing to telegraph: no more reads (every PR's open passes here).
	if (tags.tag === null && !marker) return null;
	const [note, reviewers, triaged] = await Promise.all([
		readPresetNote(ctx.reviewId, ctx.viewer).catch(() => null),
		ctx.reviews.reviewersWithProgress(ctx.reviewId).catch(() => []),
		tags.tag !== null && ownTriage(ctx),
	]);
	const otherReviewers = reviewers.some((r) => r !== ctx.viewer);
	if (tags.tag === null) {
		if (!marker) return null;
		if (!("name" in marker)) return errorInfo("", "invalid preset name");
		return {
			...errorInfo(caseOf(marker), ""),
			state: "available",
			error: null,
			updated: false,
			otherReviewers,
			actions,
		};
	}
	const at = tags.tag.lastIndexOf("@");
	// A failure while marking patch set n: only n-1 applied whole.
	const failedAt = note?.failedAt;
	const applied =
		failedAt !== undefined
			? Math.min(tags.applied, failedAt - 1)
			: tags.applied;
	return {
		name: tags.tag.slice(0, at),
		state: "applied",
		commit: tags.tag.slice(at + 1),
		appliedAt: tags.appliedAt,
		patchsets: { applied, of: tags.of },
		changed: tags.changed || triaged,
		updated: actions ? null : false,
		dropped: note?.dropped ?? [],
		error: null,
		otherReviewers,
		actions,
		replacedBy: null,
	};
}
