/*
 * A preset's triage (CAR-604): where its evidence's sources are looked up.
 * It is checked before the review it goes into is open, so the reads are
 * made here, the ones an open review makes (triage/sourceReads.ts), each
 * once for all the preset's patch sets and only when a source needs it.
 * GitHub's PR artifacts are pulled into the review first: a new review
 * holds none until its first pull, which comes after the open.
 */
import { GithubArtifactPull, pullMemory } from "../artifacts/github.js";
import { ownOnGithub, syncHashes } from "../artifacts/own.js";
import { gitArtifactIo } from "../artifacts/snapshot.js";
import { ArtifactStore } from "../artifacts/store.js";
import { fetchOverview, type PrRef } from "../gh.js";
import { runGit } from "../git.js";
import { OverviewRead } from "../overviewRead.js";
import { RefStore } from "../review/refStore.js";
import { ThreadCodeSource } from "../threadCode.js";
import { readChecks, readComments, treeReads } from "../triage/sourceReads.js";
import type { SourceContext } from "../triage/sources.js";

export interface PresetSources {
	/** The review at one patch set, as its triage's sources are looked up in it. */
	at(on: Pick<SourceContext, "head" | "base" | "files">): SourceContext;
	/** Stops what its reads left running, and resolves once nothing does. */
	close(): Promise<void>;
}

/** The sources of a preset applied to review `reviewId` of `ref`. */
export function presetSources(from: {
	/** The clone. */
	repo: string;
	ref: PrRef;
	/** The PR's page on GitHub. */
	url: string;
	/** The PR's head: where an artifact with no commit of its own is. */
	head: string;
	reviewId: string;
	viewer: string;
	signal?: AbortSignal;
}): PresetSources {
	const { repo, ref, viewer } = from;
	const stop = new AbortController();
	const signal = from.signal
		? AbortSignal.any([from.signal, stop.signal])
		: stop.signal;
	/**
	 * The review threads' texts, for a source that needs the comments alone:
	 * an OverviewRead reads the rest of the PR too, the threads' code and the
	 * commits it is on included. close() stops what is still out by then.
	 */
	let started: { read: OverviewRead; code: ThreadCodeSource } | undefined;
	const threads = (): OverviewRead => {
		const code = new ThreadCodeSource(repo);
		const read = new OverviewRead({
			ref,
			viewer,
			writes: "on",
			code,
			base: async () => ({ snapshot: from.head, ref: from.head }),
		});
		started = { read, code };
		return read;
	};
	let description: Promise<string> | undefined;
	let comments: ReturnType<SourceContext["comments"]> | undefined;
	let artifacts: ReturnType<SourceContext["artifacts"]> | undefined;
	const pulled = async () => {
		const store = new ArtifactStore(new RefStore(repo), from.reviewId, viewer);
		const pull = new GithubArtifactPull({
			ref,
			store,
			viewer,
			head: () => from.head,
			hasCommit: (oid) =>
				runGit(repo, ["cat-file", "-e", `${oid}^{commit}`]).then(
					() => true,
					() => false,
				),
			prUrl: () => from.url,
			signal,
			// The open review's: it transfers none of the images again (CAR-623).
			memory: pullMemory(`${from.reviewId}/${viewer}`),
			own: ownOnGithub(store, viewer, syncHashes(gitArtifactIo(repo).read)),
		});
		pull.start(true);
		await pull.idle();
		const { state, error } = pull.state;
		// "unavailable": GitHub has none for this viewer.
		if (state === "error") throw new Error(error ?? "no answer");
		return store.read();
	};
	return {
		at: (on) => ({
			...on,
			...treeReads(repo, on.head, signal),
			artifacts: () => {
				artifacts ??= pulled();
				return artifacts;
			},
			checks: () => readChecks(ref, on.head, signal),
			description: () => {
				description ??= fetchOverview(ref, viewer, undefined, {
					signal,
				}).then((o) => o.body);
				return description;
			},
			comments: () => {
				comments ??= readComments(ref, threads(), signal);
				return comments;
			},
		}),
		close: async () => {
			stop.abort();
			started?.code.close();
			started?.read.abort();
			await started?.read.settled;
		},
	};
}
