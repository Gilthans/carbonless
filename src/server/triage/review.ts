/**
 * `ReviewTriage` (CAR-604, spec "Storage", "Writing"): the one set of
 * functions that reads and changes a review's triage, which the page's
 * routes call. One per session, like ReviewChapters. Every check runs
 * inside the store's build, against the session as it is then.
 */
import type { Path, TriageView } from "../../shared/triage.js";
import { newEvent, type TriageEvent } from "../review/events.js";
import { foldTriage, landingView } from "./fold.js";
import type { TriageStore } from "./store.js";

/** A write on another head than the review's. */
export class TriageHeadError extends Error {
	override name = "TriageHeadError";
	constructor(
		/** The review's head now. */
		readonly head: string,
	) {
		// Shown to the reviewer as it is; the head itself is in the 409's `head`.
		super("The review moved to another version. Refresh and try again.");
	}
}

/** A write by a session pinned on a head (`--head`): it only reads. */
export class TriagePinnedError extends Error {
	override name = "TriagePinnedError";
	constructor(head: string) {
		super(`This review is pinned on ${head}: its triage is read-only`);
	}
}

interface TriageSource {
	store: TriageStore;
	/** The reviewer. */
	slug: string;
	/** The commit the session is pinned on (`--head`); null without one. */
	pinned: string | null;
	/** The review's head now: the session's snapshot's commit. */
	head: () => string;
}

export class ReviewTriage {
	constructor(private readonly source: TriageSource) {}

	/** The landing and the last path chosen. Never writes. */
	async read(): Promise<TriageView> {
		const { tip, events } = await this.source.store.read();
		return landingView(tip, events);
	}

	/** Records the path the reviewer chose on `head`, the head they saw. */
	recordPath(head: string, path: Path): Promise<void> {
		const { store, slug } = this.source;
		return store.append((existing) => {
			this.#checkHead(head);
			// Choosing again what is already chosen on this head changes nothing:
			// no commit for it (the ref's history is permanent).
			const latest = foldTriage(existing).path;
			if (latest?.head === head && latest.path === path) return null;
			const event = newEvent("triage-path", slug, { head, path }, "human");
			return { summary: "crb: triage path", events: [event as TriageEvent] };
		});
	}

	#checkHead(head: string): void {
		const { pinned } = this.source;
		if (pinned !== null) throw new TriagePinnedError(pinned);
		const now = this.source.head();
		if (head !== now) throw new TriageHeadError(now);
	}
}
