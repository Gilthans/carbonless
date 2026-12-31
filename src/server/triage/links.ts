/**
 * What the page can't resolve of an analysis's sources by itself (CAR-604,
 * call 5), from what crb has already read of the PR: never a wait for
 * GitHub. A fact not read yet is `pending`.
 */
import {
	type Source,
	type SourceLink,
	sourceKey,
} from "../../shared/triage.js";
import type { PrOverview } from "../../shared/types.js";
import { shownCheck } from "./shown.js";

/** One read of the PR as it stands: not in, failed, or in. */
export type Read<T> =
	| { state: "pending" }
	| { state: "failed"; reason: string }
	/** `stale`: from an older read than the newest, whose own part isn't in yet. */
	| { state: "ready"; value: T; stale?: true };

/** The reads the sources are looked up in. */
export interface LinkFacts {
	overview: Read<{
		checks: readonly Pick<
			PrOverview["checks"][number],
			"name" | "status" | "url"
		>[];
		/** The description as GitHub renders it. */
		bodyHtml: string;
	}>;
	/** The timeline's items that have a node id, with their review thread when they are in one. */
	timeline: Read<readonly { id: string; threadId?: string | null }[]>;
	/** The review threads' ids. */
	threads: Read<readonly string[]>;
}

const decode = (value: string): string =>
	value
		.replaceAll("&quot;", '"')
		.replaceAll("&#39;", "'")
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");

const ATTRIBUTE = /([a-z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
/** The attributes of a tag's text, lowercased names. */
function attributes(tag: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const m of tag.matchAll(ATTRIBUTE)) {
		out.set((m[1] as string).toLowerCase(), decode(m[2] ?? m[3] ?? ""));
	}
	return out;
}

const MAX_ADDRESS = 2048;
const https = (address: string | undefined): string | undefined => {
	if (!address || address.length > MAX_ADDRESS) return undefined;
	try {
		return new URL(address).protocol === "https:" ? address : undefined;
	} catch {
		return undefined;
	}
};

/**
 * The address GitHub's own HTML loads the image of `link` from: the `src`
 * of an `img` whose canonical source is `link` (an external image, GitHub
 * proxies it), or of the `img` inside a link to `link` (an attachment).
 * https only; none when `link` is no image of this HTML.
 */
function imageOf(html: string, link: string): string | undefined {
	for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
		const at = attributes(m[0]);
		if (at.get("data-canonical-src") === link || at.get("src") === link) {
			const src = https(at.get("src"));
			if (src) return src;
		}
	}
	for (const m of html.matchAll(/<a\b[^>]*>\s*(<img\b[^>]*>)/gi)) {
		const a = attributes(m[0].slice(0, m[0].indexOf(">") + 1));
		if (a.get("href") !== link) continue;
		const src = https(attributes(m[1] as string).get("src"));
		if (src) return src;
	}
	return signedImageOf(html, link);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The hosts GitHub serves an attachment's image from, signed. */
const IMAGE_HOSTS = new Set([
	"private-user-images.githubusercontent.com",
	"user-images.githubusercontent.com",
]);

/**
 * An attachment (`github.com/user-attachments/assets/<uuid>`) as the HTML
 * has it when its own link is the signed address: the `img` (or the link
 * around one) on exactly GitHub's image host whose path holds the cited
 * uuid. https only; a cited address that isn't a uuid matches nothing.
 */
function signedImageOf(html: string, link: string): string | undefined {
	const cited =
		/^https:\/\/github\.com\/user-attachments\/assets\/([^/?#]+)$/.exec(
			link,
		)?.[1];
	if (!cited || !UUID.test(cited)) return undefined;
	const holds = (address: string | undefined): address is string => {
		const url = https(address) && new URL(address as string);
		return (
			!!url &&
			IMAGE_HOSTS.has(url.hostname) &&
			url.pathname.toLowerCase().includes(cited.toLowerCase())
		);
	};
	for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
		const src = attributes(m[0]).get("src");
		if (holds(src)) return src;
	}
	return undefined;
}

/** `found` where one read finds it; else pending while a read is out, failed if one failed, else missing. */
function combine(
	reads: readonly Read<unknown>[],
	found: (() => SourceLink | null)[],
): SourceLink {
	for (const f of found) {
		const link = f();
		if (link) return link;
	}
	// A read of an older one holds nothing newer: what it lacks may just have come.
	if (
		reads.some((r) => r.state === "pending" || (r.state === "ready" && r.stale))
	) {
		return { state: "pending" };
	}
	const bad = reads.find((r) => r.state === "failed");
	if (bad?.state === "failed") return { state: "failed", reason: bad.reason };
	return { state: "missing" };
}

/** `link` marked stale when the read it came from is an older one's. */
const from = (read: Read<unknown>, link: SourceLink): SourceLink =>
	read.state === "ready" && read.stale && link.state === "found"
		? { ...link, stale: true }
		: link;

/** The links of the sources that need one (a check, a comment, a link), by `sourceKey`. */
export function resolveLinks(
	sources: readonly Source[],
	facts: LinkFacts,
): Record<string, SourceLink> {
	const out: Record<string, SourceLink> = {};
	for (const source of sources) {
		if ("check" in source) {
			const { check } = source;
			out[sourceKey(source)] = combine(
				[facts.overview],
				[
					() => {
						if (facts.overview.state !== "ready") return null;
						const c = facts.overview.value.checks.find(
							(c) => c.name === check || shownCheck(c.name) === check,
						);
						return c
							? from(facts.overview, {
									state: "found",
									check: {
										status: c.status,
										...(c.url ? { url: c.url } : {}),
									},
								})
							: null;
					},
				],
			);
		} else if ("comment" in source) {
			const { comment } = source;
			out[sourceKey(source)] = combine(
				[facts.threads, facts.timeline],
				[
					() =>
						facts.threads.state === "ready" &&
						facts.threads.value.includes(comment)
							? from(facts.threads, { state: "found", thread: comment })
							: null,
					() => {
						if (facts.timeline.state !== "ready") return null;
						const item = facts.timeline.value.find((i) => i.id === comment);
						if (!item) return null;
						return from(facts.timeline, {
							state: "found",
							...(item.threadId ? { thread: item.threadId } : {}),
						});
					},
				],
			);
		} else if ("link" in source) {
			const { link } = source;
			out[sourceKey(source)] =
				facts.overview.state === "ready"
					? from(facts.overview, {
							state: "found",
							...(() => {
								const image = imageOf(facts.overview.value.bodyHtml, link);
								return image ? { image } : {};
							})(),
						})
					: facts.overview.state === "failed"
						? { state: "failed", reason: facts.overview.reason }
						: { state: "pending" };
		}
	}
	return out;
}
