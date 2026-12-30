/**
 * The reviewer's chapters ref of a review (CAR-34, spec "Storage"):
 * `refs/crb/reviews/<id>/reviewers/<reviewer>/chapters` in the cache
 * clone. Events only, one write at a time in this process, each built on
 * the tip it lands on (RefStore.appendBuilt). Never pushed, never fetched.
 * A review that never had a split has no ref.
 */
import { stampAfter } from "../agent/store.js";
import {
	type ChaptersEvent,
	type CrbEvent,
	isChaptersEvent,
	isLowerUlid,
	isSlug,
} from "../review/events.js";
import type { RefStore } from "../review/refStore.js";

export const chaptersRef = (reviewId: string, slug: string): string =>
	`refs/crb/reviews/${reviewId}/reviewers/${slug}/chapters`;

export class ChaptersStore {
	readonly #ref: string;
	#writes: Promise<unknown> = Promise.resolve();

	/**
	 * Once its writes queued so far, and any queued meanwhile, have ended
	 * (crb's shutdown waits for them: CAR-601).
	 */
	async settled(): Promise<void> {
		let writes: Promise<unknown>;
		do {
			writes = this.#writes;
			await writes;
		} while (writes !== this.#writes);
	}

	constructor(
		private readonly store: RefStore,
		reviewId: string,
		private readonly slug: string,
	) {
		if (!isSlug(slug)) throw new Error(`Invalid reviewer slug: ${slug}`);
		// The id is a ref path segment: anything else could leave the review's refs.
		if (!isLowerUlid(reviewId))
			throw new Error(`Invalid review id: ${reviewId}`);
		this.#ref = chaptersRef(reviewId, slug);
	}

	get ref(): string {
		return this.#ref;
	}

	/** Every valid event of the ref, oldest commit first; none without a ref. */
	async events(): Promise<CrbEvent[]> {
		return (await this.store.readEventsAt(this.#ref)).events;
	}

	/** The events with the tip they were read at ("" before the first write). */
	async read(): Promise<{ tip: string; events: CrbEvent[] }> {
		const { tip, events } = await this.store.readEventsAt(this.#ref);
		return { tip: tip ?? "", events };
	}

	/** The ref's tip, "" before the first write. */
	async revision(): Promise<string> {
		return (await this.store.tip(this.#ref)) ?? "";
	}

	/**
	 * One write at a time; `build` sees the tip's events, throws to refuse,
	 * returns null to write nothing. A moved tip builds again on the new
	 * one. Events are stamped after the tip's, in the order built, so the
	 * fold's `(ts, id)` order follows the write order.
	 */
	append(
		build: (
			events: CrbEvent[],
		) => { summary: string; events: ChaptersEvent[] } | null,
	): Promise<void> {
		const run = async () => {
			try {
				await this.store.appendBuilt(this.#ref, this.slug, (existing) => {
					const built = build(existing);
					if (!built || built.events.length === 0) throw NOTHING;
					// This ref holds chapters events only, whatever a caller built.
					const stray = built.events.find(
						(e) => !isChaptersEvent(e as CrbEvent),
					);
					if (stray) {
						throw new Error(
							`Refusing to write a ${String(stray.type)} event to the chapters ref`,
						);
					}
					const first = stampAfter(existing);
					const events = built.events.map(
						(e, i) => ({ ...e, ts: first + i }) as ChaptersEvent,
					);
					return { summary: built.summary, events };
				});
			} catch (error) {
				if (error === NOTHING) return;
				throw error;
			}
		};
		const next = this.#writes.then(run);
		this.#writes = next.catch(() => {});
		return next;
	}
}

/** Thrown out of a build that writes nothing. */
const NOTHING = Symbol("nothing to write");
