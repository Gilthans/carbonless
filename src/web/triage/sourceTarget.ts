import type { ArtifactFileView } from "../../shared/artifacts";
import { sourceQuery } from "../../shared/codeRef";
import { imageTypeOf } from "../../shared/imageTypes";
import {
	type Source,
	type SourceLink,
	sourceKey,
	type TriageView,
} from "../../shared/triage";
import { codeLinkSearch, patchsetAt } from "../agent/codeLinks";
import { blobUrl } from "../api";
import type { FilesSearch } from "../files/landing";
import { safeHref } from "../ui";
import { linkLabel } from "./linkLabel";

export { sourceKey };

/** A read of the PR the chips need: not in, failed, or in. Never the same as "there is none". */
export type Fact<T> =
	| { state: "pending" }
	| { state: "failed"; reason: string }
	| { state: "ready"; value: T };

/** What the page knows of the PR that a source's chip needs (useSourceFacts). */
export interface SourceFacts {
	diff: Fact<{
		/** The head the evidence opens at (TriageView.sourcesHead), and the files Files changed has there, of those the sources name. */
		currentHead: string;
		paths: ReadonlySet<string>;
		/** They couldn't be read: `paths` is empty. */
		pathsFailed?: boolean;
		/** The files of the diff Files changed shows: a patch set's, where the PR moved past it. */
		shownPaths: ReadonlySet<string>;
		shownHead: string;
		patchsets: readonly { number: number; head: string; mergeBase?: string }[];
	}>;
	/** The PR's page on GitHub. */
	prUrl: Fact<string>;
	artifacts: Fact<{
		revision: string;
		importing: boolean;
		/** Why GitHub's artifacts couldn't be read; null when they could (or aren't read yet). */
		githubError: string | null;
		files: readonly ArtifactFileView[];
	}>;
	/** What the server read for the check, comment and link sources: `TriageView.sourceLinks`; undefined until the triage is read. */
	links: TriageView["sourceLinks"] | undefined;
}

/** Whose sources these are: the analysis's push and whether the item is from an earlier analysis. */
export interface SourceAt {
	/** The analysis's head. */
	head: string;
	/** Its merge base: of two patch sets with that head (a retarget), says which. */
	base: string;
	/** The analysis is of a push that is not the triage's head now. */
	older: boolean;
	/** The patch set of the analysis's head; null when it is none. */
	patchset: number | null;
	/** The item is kept from an earlier analysis: its sources' push isn't known. */
	kept: boolean;
}

/** What a thumbnail's slot holds: it is there from the first render, whatever is known. */
export interface Thumb {
	state: "pending" | "failed" | "none" | "ready";
	reason?: string;
	/** Only a `ready` one: the address the image loads from. */
	src?: string;
}

type State =
	| { state: "pending" }
	| { state: "failed"; reason: string }
	| { state: "missing" }
	| { state: "ready" };

interface Common {
	/** The chip's whole text. */
	label: string;
	/** Its start, which may be cut short, and its end, which never is (a file's lines). Of a link neither is (linkLabel.ts). */
	lead: string;
	tail: string;
	/** Everything on one line, for the tooltip. */
	tip: string;
	/** It shows what is there now, though the source is of an earlier push. */
	older: boolean;
}

export type SourceTarget = Common &
	State &
	(
		| {
				kind: "file";
				/** In the PR's diff: where Files changed opens it. */
				search?: FilesSearch;
				/** Not in the diff: the file on GitHub at the analyzed head. */
				github?: string;
		  }
		| { kind: "artifact"; search?: FilesSearch; thumb: Thumb | null }
		| {
				kind: "check";
				status: "failing" | "pending" | "passing" | null;
				href: string | undefined;
		  }
		| { kind: "quote"; text: string }
		| { kind: "comment"; thread: string | undefined }
		| { kind: "link"; href: string | undefined; thumb: Thumb | null }
	);

/** The same source named twice is one chip. */
export const uniqueSources = (sources: readonly Source[]): Source[] => [
	...new Map(sources.map((s) => [sourceKey(s), s])).values(),
];

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/**
 * What a source opens in Files changed is the diff the agent read: the full
 * one. The page's own default, once there is an earlier patch set, is what
 * changed since it, where the lines may be no change, or not there.
 */
const FULL_DIFF = { from: "branch" } as const;
const EARLIER = "of an earlier push, shown as it is now";
const OID = /^[0-9a-f]{40}$/;

/** The hosts GitHub serves an attachment's image from, as the server has them (triage/links.ts). */
const ATTACHMENT_HOSTS: ReadonlySet<string> = new Set([
	"private-user-images.githubusercontent.com",
	"user-images.githubusercontent.com",
]);

/** Whether the address is one GitHub's own HTML would show as an image: https, an image extension or an attachment. */
function imageLike(link: string): boolean {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return false;
	}
	if (url.protocol !== "https:") return false;
	return (
		(url.hostname === "github.com" &&
			url.pathname.startsWith("/user-attachments/assets/")) ||
		ATTACHMENT_HOSTS.has(url.hostname) ||
		imageTypeOf(url.pathname) !== null
	);
}

/** `https://github.com/o/r` of a pull page's address; undefined for anything else. */
function repoPage(prUrl: string): string | undefined {
	const m = /^(https:\/\/[^/?#]+\/[^/?#]+\/[^/?#]+)\/pull\/\d+/.exec(prUrl);
	return m ? safeHref(m[1]) : undefined;
}

/** A file on GitHub at a commit; every path segment encoded. */
const blobLink = (
	repo: string,
	head: string,
	path: string,
	range: [number, number] | undefined,
) =>
	`${repo}/blob/${head}/${path.split("/").map(encodeURIComponent).join("/")}${
		range
			? `${sourceQuery(path)}#L${range[0]}${range[0] === range[1] ? "" : `-L${range[1]}`}`
			: ""
	}`;

/** What the server said of a source, as a state; none yet reads as pending. */
function linked(
	source: Source,
	facts: SourceFacts,
): {
	state: State["state"];
	reason?: string;
	link?: SourceLink & { state: "found" };
} {
	const link = facts.links?.[sourceKey(source)];
	if (!link || link.state === "pending") return { state: "pending" };
	if (link.state === "failed") return { state: "failed", reason: link.reason };
	if (link.state === "missing") return { state: "missing" };
	return { state: "ready", link };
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
		const common = {
			kind: "file" as const,
			label: `${base(file)}${lines ? `:${lines}` : ""}`,
			lead: base(file),
			tail: lines ? `:${lines}` : "",
		};
		const where = `${file}${lines ? `, lines ${lines}` : ""}`;
		const { diff } = facts;
		if (diff.state !== "ready") {
			return diff.state === "failed"
				? {
						...common,
						state: "failed",
						reason: diff.reason,
						tip: `${where}: the PR's files couldn't be read (${diff.reason})`,
						older: false,
					}
				: {
						...common,
						state: "pending",
						tip: `${where}: reading the PR's files`,
						older: false,
					};
		}
		const { shownPaths, shownHead, patchsets, currentHead } = diff.value;
		// An earlier push that is a patch set opens there; any other, the
		// head the evidence opens at now, viewed as a head while no patch set
		// is on it: always a comparison named, never the one last viewed.
		const atPatchset =
			at.older && !at.kept && at.patchset !== null && OID.test(at.head);
		const paths = atPatchset ? shownPaths : diff.value.paths;
		const opens = atPatchset ? at.head : currentHead;
		/** It opens where the agent read it. */
		const own = !at.kept && opens === at.head;
		// On none's merge base: the newest, as the server says it.
		const ps = patchsetAt([...patchsets].reverse(), opens, at.base);
		const place = ps ? `patch set ${ps.number}` : opens.slice(0, 7);
		const lined = codeLinkSearch(
			{ path: file, ...(range ? { start: range[0], end: range[1] } : {}) },
			opens,
			paths,
			ps ? [ps] : [],
		);
		if (lined) {
			return {
				...common,
				state: "ready",
				search: { ...lined, ...FULL_DIFF },
				tip: !own
					? `${where}, of an earlier push, shown at ${place}`
					: at.older || opens !== shownHead
						? `${where}, at ${place}`
						: where,
				older: !own,
			};
		}
		// Not in the diff: the file stands in the head's tree all the same.
		if (facts.prUrl.state !== "ready") {
			return facts.prUrl.state === "failed"
				? {
						...common,
						state: "failed",
						reason: facts.prUrl.reason,
						tip: `${where}: the PR's address couldn't be read (${facts.prUrl.reason})`,
						older: false,
					}
				: {
						...common,
						state: "pending",
						tip: `${where}: reading the PR`,
						older: false,
					};
		}
		const repo = repoPage(facts.prUrl.value);
		if (!repo || !OID.test(at.head)) {
			return {
				...common,
				state: "missing",
				tip: `${where}: the PR doesn't change it, and there is no GitHub page to open it on`,
				older: false,
			};
		}
		return {
			...common,
			state: "ready",
			github: blobLink(repo, at.head, file, range),
			tip:
				!atPatchset && diff.value.pathsFailed
					? `${where}: that push's files couldn't be read. Opens it on GitHub at ${at.head.slice(0, 7)}`
					: behind
						? `${where}: isn't in the current diff (an earlier push may have changed it). Opens it on GitHub at ${at.head.slice(0, 7)}`
						: `${where}: ${opens === shownHead ? "the PR doesn't change this file" : "Files changed has no diff of it at that push"}. Opens it on GitHub at ${at.head.slice(0, 7)}`,
			older: false,
		};
	}
	if ("artifact" in source) {
		const { artifact, side } = source;
		const common = {
			kind: "artifact" as const,
			label: base(artifact),
			lead: base(artifact),
			tail: "",
			older: behind,
		};
		const tip = `Review artifact ${artifact}${side ? ` (${side})` : ""}${behind ? `, ${EARLIER}` : ""}`;
		const slot = imageTypeOf(artifact) !== null;
		const { artifacts } = facts;
		if (artifacts.state !== "ready") {
			const failed = artifacts.state === "failed";
			return {
				...common,
				state: failed ? "failed" : "pending",
				...(failed ? { reason: artifacts.reason } : {}),
				tip: failed
					? `${tip}: the artifacts couldn't be read (${artifacts.reason})`
					: `${tip}: reading the artifacts`,
				thumb: slot
					? failed
						? { state: "failed", reason: artifacts.reason }
						: { state: "pending" }
					: null,
			} as SourceTarget;
		}
		const file = artifacts.value.files.find(
			(f) => f.artifact.path === artifact,
		);
		if (!file && artifacts.value.githubError !== null) {
			const reason = artifacts.value.githubError;
			return {
				...common,
				state: "failed",
				reason,
				tip: `${tip}: GitHub's artifacts couldn't be read (${reason})`,
				thumb: slot ? { state: "failed", reason } : null,
			} as SourceTarget;
		}
		if (!file) {
			// GitHub's artifacts still coming in may hold it.
			const importing = artifacts.value.importing;
			return {
				...common,
				state: importing ? "pending" : "missing",
				tip: importing
					? `${tip}: GitHub's artifacts are being imported`
					: `${tip}: not among the review's artifacts`,
				thumb: slot
					? importing
						? { state: "pending" }
						: { state: "none" }
					: null,
			} as SourceTarget;
		}
		const version = file.artifact;
		const old = side === "base" || (side === undefined && !version.after);
		const bytes = old ? version.before : version.after;
		return {
			...common,
			state: "ready",
			tip,
			search: { path: artifact, artifact: true, ...FULL_DIFF },
			thumb: slot
				? bytes
					? {
							state: "ready",
							src: blobUrl(
								artifacts.value.revision,
								file.index,
								old ? "old" : "new",
							),
						}
					: { state: "none" }
				: null,
		};
	}
	if ("check" in source) {
		const got = linked(source, facts);
		const check = got.link?.check;
		return {
			kind: "check",
			label: source.check,
			lead: source.check,
			tail: "",
			tip:
				got.state === "failed"
					? `CI check ${source.check}: couldn't be read (${got.reason})`
					: got.state === "missing"
						? `CI check ${source.check}: not among the head's checks`
						: `CI check ${source.check}${check ? `: ${check.status}` : ""}${behind ? `, ${EARLIER}` : ""}`,
			state: got.state,
			...(got.state === "failed" ? { reason: got.reason ?? "" } : {}),
			status: check?.status ?? null,
			href: safeHref(check?.url),
			older: behind && got.state === "ready",
		} as SourceTarget;
	}
	if ("description" in source) {
		return {
			kind: "quote",
			label: "description",
			lead: "description",
			tail: "",
			tip: "A quote from the PR's description",
			state: "ready",
			text: source.description,
			older: false,
		};
	}
	if ("comment" in source) {
		const got = linked(source, facts);
		return {
			kind: "comment",
			label: "comment",
			lead: "comment",
			tail: "",
			tip:
				got.state === "failed"
					? `A comment: couldn't be read (${got.reason})`
					: got.state === "missing"
						? "A comment crb can't find on the PR"
						: got.link?.thread
							? "A comment: its thread on Details"
							: "A comment on the PR: Details",
			state: got.state,
			...(got.state === "failed" ? { reason: got.reason ?? "" } : {}),
			thread: got.link?.thread,
			older: false,
		} as SourceTarget;
	}
	const { link } = source;
	const { host, rest } = linkLabel(link);
	const href = safeHref(link);
	let thumb: Thumb | null = null;
	if (href && imageLike(link)) {
		const got = linked(source, facts);
		const image = got.link?.image;
		thumb =
			got.state === "failed"
				? { state: "failed", reason: got.reason ?? "" }
				: got.state === "pending"
					? { state: "pending" }
					: image && /^https:\/\//.test(image)
						? { state: "ready", src: image }
						: { state: "none" };
	}
	return {
		kind: "link",
		label: host + rest,
		lead: host,
		tail: rest,
		tip: href ? link : `${link} (not opened: it isn't an http(s) address)`,
		state: "ready",
		href,
		thumb,
		older: false,
	};
}

/** Whether the triage still waits on something the server is reading: ask again. */
export const hasPendingLinks = (view: TriageView | undefined): boolean =>
	Object.values(view?.sourceLinks ?? {}).some(
		(l) => l.state === "pending" || (l.state === "found" && l.stale === true),
	);
