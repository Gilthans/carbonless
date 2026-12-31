import type { Snapshot } from "../../shared/types.js";
import { ensureClone, fetchPr, isCloning } from "../clone.js";
import { buildSnapshot, loadFileHunks } from "../diff/snapshot.js";
import { fetchPrMeta, type PrRef } from "../gh.js";
import type { AgentDiff } from "./reads.js";

/**
 * The agent's reads of PRs other than the one under review (CAR-267): any
 * PR the reviewer's login can read, from crb's own clone of its repo, made
 * first when there is none. It is a read: no review, mark or patch set
 * starts there. Only the reviewer opening the PR does that.
 */

/** A PR as the agent reads it: its current head against its own merge base. */
export interface OtherPr extends PrRef {
	/** crb's clone of its repo. */
	clone: string;
	head: string;
	/** Its base branch's tip (a landed PR's recorded base). */
	base: string;
	mergeBase: string;
	diff: AgentDiff;
}

/** How long a tool waits for a PR (a first clone can take minutes) before it says to call again. */
const OTHER_PR_WAIT_MS = 20_000;
/** A PR read this recently is as it was: its head isn't asked for again. */
const OTHER_PR_FRESH_MS = 30_000;
/** PRs kept. */
const KEPT = 8;

/** The PR isn't in yet: a clone or a fetch still runs, and goes on. */
export class StillReadingError extends Error {}

/** The full diff of a snapshot, for the agent's `diff` (Session.agentDiff's, and another PR's). */
export function fullDiff(
	clone: string,
	s: Snapshot,
	to: number | null,
): AgentDiff {
	return {
		base: s.base,
		head: s.head,
		mergeBase: s.base,
		from: null,
		to,
		files: s.files.map((f) => {
			const changes = f.clusters
				.filter((x) => x.kind === "file" && x.label)
				.map((x) => x.label as string);
			return {
				index: f.index,
				path: f.path,
				basePath: f.oldPath ?? f.path,
				...(f.oldPath !== undefined ? { oldPath: f.oldPath } : {}),
				status: f.status,
				...(f.binary ? { binary: true } : {}),
				...(changes.length > 0 ? { changes } : {}),
			};
		}),
		hunks: (index) => loadFileHunks(clone, s, index),
	};
}

async function readPr(ref: PrRef): Promise<OtherPr> {
	const meta = await fetchPrMeta(ref);
	const clone = await ensureClone(meta.owner, meta.repo);
	const { baseTip, head, mergeBase } = await fetchPr(clone, meta);
	const snapshot = await buildSnapshot(clone, mergeBase, head);
	return {
		owner: meta.owner,
		repo: meta.repo,
		number: meta.number,
		clone,
		head,
		base: baseTip,
		mergeBase,
		diff: fullDiff(clone, snapshot, null),
	};
}

export class OtherPrs {
	readonly #reads = new Map<string, { pr: Promise<OtherPr>; at: number }>();
	readonly #waitMs: number;

	constructor(waitMs = OTHER_PR_WAIT_MS) {
		this.#waitMs = waitMs;
	}

	/**
	 * PR `ref`, read now or a moment ago. A read that takes longer than the
	 * wait goes on: StillReadingError, and the next call joins it.
	 */
	async read(ref: PrRef): Promise<OtherPr> {
		const key = `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();
		const known = this.#reads.get(key);
		let pr = known?.pr;
		if (!known || Date.now() - known.at > OTHER_PR_FRESH_MS) {
			// Counted from when it is in: a long clone isn't stale on arrival.
			const entry = { pr: readPr(ref), at: Number.POSITIVE_INFINITY };
			pr = entry.pr;
			this.#reads.delete(key);
			this.#reads.set(key, entry);
			entry.pr.then(
				() => {
					entry.at = Date.now();
				},
				() => {
					if (this.#reads.get(key) === entry) this.#reads.delete(key);
				},
			);
			for (const old of this.#reads.keys()) {
				if (this.#reads.size <= KEPT) break;
				this.#reads.delete(old);
			}
		}
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				const name = `${ref.owner}/${ref.repo}`;
				reject(
					new StillReadingError(
						isCloning(ref.owner, ref.repo)
							? `crb is still cloning ${name}: call again in a moment`
							: `crb is still fetching ${name}#${ref.number}: call again in a moment`,
					),
				);
			}, this.#waitMs);
		});
		try {
			return await Promise.race([pr as Promise<OtherPr>, late]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** PR `ref`'s head as read here (it exists, and the reviewer can read it); undefined when it wasn't. */
	async headOf(ref: PrRef): Promise<string | undefined> {
		const key = `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();
		const known = this.#reads.get(key);
		if (!known || known.at === Number.POSITIVE_INFINITY) return undefined;
		return known.pr.then(
			(pr) => pr.head,
			() => undefined,
		);
	}
}
