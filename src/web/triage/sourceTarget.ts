import type { ArtifactFileView } from "../../shared/artifacts";
import { imageTypeOf } from "../../shared/imageTypes";
import type { Source } from "../../shared/triage";
import type { PrOverview, ReviewThread } from "../../shared/types";
import { blobUrl } from "../api";
import { ARTIFACTS_FOLDER } from "../artifacts/useArtifactFiles";
import type { FilesSearch } from "../files/landing";
import { safeHref } from "../ui";

/** What the page knows of the PR that a source's chip needs; undefined while it is read. */
export interface SourceFacts {
	checks: PrOverview["checks"] | undefined;
	threads: readonly Pick<ReviewThread, "id">[] | undefined;
	artifacts:
		| { revision: string; files: readonly ArtifactFileView[] }
		| undefined;
}

/** Whose sources these are: the analysis's push and whether the item is from an earlier analysis. */
export interface SourceAt {
	/** The analysis is of a push that is not the review's head now. */
	older: boolean;
	/** The patch set of the analysis's head; null when it is none. */
	patchset: number | null;
	/** The item is kept from an earlier analysis: its sources' push isn't known. */
	kept: boolean;
}

interface Common {
	/** Short, on the chip. */
	label: string;
	/** Everything on one line, for the tooltip. */
	tip: string;
	/** It shows what is there now, though the source is of an earlier push. */
	older: boolean;
}

export type SourceTarget = Common &
	(
		| { kind: "file"; search: FilesSearch }
		| { kind: "artifact"; search: FilesSearch; image: string | undefined }
		| {
				kind: "check";
				status: PrOverview["checks"][number]["status"] | null;
				href: string | undefined;
		  }
		| { kind: "quote"; text: string }
		| { kind: "comment"; thread: string | undefined }
		| { kind: "link"; href: string | undefined; image: string | undefined }
	);

/** A source's identity: React's key and the chip's `Source`. */
export const sourceKey = (source: Source): string => JSON.stringify(source);

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const EARLIER = "of an earlier push, shown as it is now";

/** The address of an image the PR's own HTML would load: https only. */
function imageLink(link: string): string | undefined {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:") return undefined;
	const github =
		(url.hostname === "github.com" &&
			url.pathname.startsWith("/user-attachments/assets/")) ||
		url.hostname.endsWith("user-images.githubusercontent.com");
	return github || imageTypeOf(url.pathname) !== null ? url.href : undefined;
}

/** What a source's chip shows and opens (CAR-604, call 5). */
export function sourceTarget(
	source: Source,
	at: SourceAt,
	facts: SourceFacts,
): SourceTarget {
	const behind = at.older || at.kept;
	if ("file" in source) {
		const { file, range } = source;
		const lines = range
			? range[0] === range[1]
				? `${range[0]}`
				: `${range[0]}–${range[1]}`
			: "";
		const search: FilesSearch = { path: file };
		if (range) {
			search.line = range[0];
			search.side = "RIGHT";
			if (range[1] > range[0]) search.end = range[1];
		}
		// An earlier push that is a patch set opens there; any other, now.
		const atPatchset = at.older && !at.kept && at.patchset !== null;
		if (atPatchset) search.ps = at.patchset as number;
		const older = behind && !atPatchset;
		return {
			kind: "file",
			label: `${base(file)}${lines ? `:${lines}` : ""}`,
			tip: `${file}${lines ? `, lines ${lines}` : ""}${atPatchset ? `, at patch set ${at.patchset}` : older ? `, ${EARLIER}` : ""}`,
			search,
			older,
		};
	}
	if ("artifact" in source) {
		const { artifact, side } = source;
		const file = facts.artifacts?.files.find(
			(f) => f.artifact.path === artifact,
		);
		const version = file?.artifact;
		const old = side === "base" || (side === undefined && !version?.after);
		let image: string | undefined;
		if (
			file &&
			facts.artifacts &&
			imageTypeOf(artifact) !== null &&
			(old ? version?.before : version?.after)
		) {
			image = blobUrl(
				facts.artifacts.revision,
				file.index,
				old ? "old" : "new",
			);
		}
		return {
			kind: "artifact",
			label: base(artifact),
			tip: `Review artifact ${artifact}${side ? ` (${side})` : ""}${behind ? `, ${EARLIER}` : ""}`,
			search: { path: `${ARTIFACTS_FOLDER}/${artifact}` },
			image,
			older: behind,
		};
	}
	if ("check" in source) {
		const found = facts.checks?.find((c) => c.name === source.check);
		return {
			kind: "check",
			label: source.check,
			tip: `CI check ${source.check}${found ? `: ${found.status}` : ""}${behind ? `, ${EARLIER}` : ""}`,
			status: found?.status ?? null,
			href: safeHref(found?.url),
			older: behind,
		};
	}
	if ("description" in source) {
		return {
			kind: "quote",
			label: "description",
			tip: "A quote from the PR's description",
			text: source.description,
			older: false,
		};
	}
	if ("comment" in source) {
		const thread = facts.threads?.find((t) => t.id === source.comment)?.id;
		return {
			kind: "comment",
			label: "comment",
			tip: thread ? "A comment: its thread on Details" : "A comment on the PR",
			thread,
			older: false,
		};
	}
	const { link } = source;
	let host = link;
	try {
		const url = new URL(link);
		host = url.host
			? `${url.host}${url.pathname === "/" ? "" : url.pathname}`
			: link;
	} catch {}
	const href = safeHref(link);
	return {
		kind: "link",
		label: host,
		tip: href ? link : `${link} (not opened: it isn't an http(s) address)`,
		href,
		image: href ? imageLink(link) : undefined,
		older: false,
	};
}
