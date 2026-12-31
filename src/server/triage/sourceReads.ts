/**
 * The reads a source check makes of the clone and of GitHub (sources.ts),
 * shared by an open review (Session) and by a preset's triage, which is
 * checked before its review is open (preset/sources.ts).
 */
import { readBlob } from "../catFile.js";
import { statBlob } from "../diff/snapshot.js";
import { fetchCommitChecks, fetchPrTexts, type PrRef } from "../gh.js";
import { mapCheck } from "../overview.js";
import type { OverviewRead } from "../overviewRead.js";
import { checkOid } from "../rereview/shape.js";
import { treePath } from "../treePath.js";
import type { SourceContext } from "./sources.js";

/** Lines of a file's bytes, a last one without its newline counted; null for a binary one (a NUL near its start, as git tells). */
function linesOf(bytes: Buffer): number | null {
	if (bytes.subarray(0, 8000).includes(0)) return null;
	let lines = 0;
	for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) {
		lines++;
	}
	return bytes.length > 0 && bytes.at(-1) !== 10 ? lines + 1 : lines;
}

/** The files of `head`'s tree, only ever read inside it, by cat-file's stdin. */
export function treeReads(
	repo: string,
	head: string,
	signal?: AbortSignal,
): Pick<SourceContext, "fileSize" | "lineCount"> {
	const blob = async (path: string) => {
		const checked = treePath(path);
		return checked === null
			? null
			: statBlob(repo, `${checkOid(head)}:${checked}`);
	};
	return {
		fileSize: async (path) => (await blob(path))?.size ?? null,
		lineCount: async (path) => {
			const at = await blob(path);
			return at && linesOf(await readBlob(repo, at.oid, signal));
		},
	};
}

/** `head`'s CI checks. */
export const readChecks = async (
	ref: PrRef,
	head: string,
	signal?: AbortSignal,
): ReturnType<SourceContext["checks"]> =>
	(await fetchCommitChecks(ref, head, { signal })).flatMap(
		(n) => mapCheck(n) ?? [],
	);

/** Every comment others can see: the conversation's and reviews', and `read`'s threads'. */
export async function readComments(
	ref: PrRef,
	reading: Promise<OverviewRead> | OverviewRead,
	signal?: AbortSignal,
): ReturnType<SourceContext["comments"]> {
	const [texts, found] = await Promise.all([
		fetchPrTexts(ref, { signal }),
		(async () => {
			const read = await reading;
			const { threads } = await read.threads("summary");
			return read.comments(threads.map((t) => t.id));
		})(),
	]);
	return [
		...texts.map(({ id, body }) => ({ ids: [id], body })),
		...found.threads.flatMap((t) =>
			t.comments
				.filter((c) => !c.pending)
				// A thread's id names its opening comment.
				.map((c, i) => ({
					ids: i === 0 ? [c.id, t.threadId] : [c.id],
					body: c.body,
				})),
		),
	];
}
