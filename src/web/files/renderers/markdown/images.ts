import { assetIdOf } from "../../../../shared/githubAssets";
import { isImagePath } from "../../../../shared/imageTypes";
import type { FileSummary } from "../../../../shared/types";
import { blobUrl, reviewApiPath, treeBlobUrl } from "../../../api";

/**
 * What the view reads of the review's files to load an image from, and to
 * show a changed one's change (the image view's facts: sizes, same blob).
 */
export type ImageFile = Pick<
	FileSummary,
	| "index"
	| "path"
	| "oldPath"
	| "status"
	| "binary"
	| "lfs"
	| "submodule"
	| "oldSize"
	| "newSize"
	| "sameBlob"
>;

/**
 * A relative image src (as `localSrc` hands it over: decoded, maybe with
 * `..`, `?`, `#` or control characters, all of it a path) resolved against
 * the directory of the Markdown file at `mdPath`, as a repo path; null when
 * it climbs above the repo root. A leading `/` is the repo's root, as on
 * GitHub. Only ever compared with the review's paths: never part of a URL.
 */
export function repoPathOf(src: string, mdPath: string): string | null {
	const dir = mdPath.split("/").slice(0, -1);
	const parts = src.startsWith("/") ? [] : dir;
	const out: string[] = [...parts];
	for (const seg of src.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (out.length === 0) return null;
			out.pop();
			continue;
		}
		out.push(seg);
	}
	return out.length ? out.join("/") : null;
}

/** Where one side of a Markdown file reads its images (`imageResolver`, `imageChange`). */
export interface ImageSideOpts {
	/** The Markdown file's path at the head. */
	mdPath: string;
	/**
	 * Its path on the old side when it moved: the full diff's, the base's
	 * (`FileSummary.oldPath`); the since view's, the compared patch set's
	 * (the since hunks' `oldPath`, the interdiff's rename).
	 */
	mdOldPath?: string;
	files: readonly ImageFile[];
	side: "old" | "new";
	/** The since view's compared patch set (blobUrl's `from`). */
	from?: number;
}

/**
 * The repo path a src names on this side, and the review's changed file
 * it is, if any. An old side's srcs resolve against the Markdown file's
 * old path (where that side's file was: the base's, or the compared patch
 * set's). The full diff's old side also names a renamed image by its old
 * path (the base has it there). The new side, and the since view's old
 * side, look images up by the head's paths: one the PR renamed after the
 * compared patch set isn't found by its old name and loads through the
 * tree route at that patch set's head, where that name is.
 */
function sideLookup(opts: ImageSideOpts): (src: string) => {
	path: string | null;
	file: ImageFile | undefined;
} {
	const old = opts.side === "old";
	const base = old && opts.from === undefined;
	const mdPath = old ? (opts.mdOldPath ?? opts.mdPath) : opts.mdPath;
	const byPath = new Map<string, ImageFile>();
	for (const f of opts.files) {
		byPath.set(base ? (f.oldPath ?? f.path) : f.path, f);
	}
	return (src) => {
		const path = repoPathOf(src, mdPath);
		return { path, file: path === null ? undefined : byPath.get(path) };
	};
}

/**
 * The image resolver for one side of a Markdown file (renderBlocks'
 * `image`). A relative src resolves to a repo path (`sideLookup`); one
 * with an image extension loads at the file's revision (CAR-268):
 *
 * - one of the review's changed files loads that file's side through the
 *   blob route, by its index (that route never reads a path); a side the
 *   file doesn't have, an LFS pointer or a submodule gets null;
 * - any other loads through the tree route, by its path: the new side at
 *   the head, the full diff's old side too (a file the PR didn't change is
 *   the same at the merge base), the since view's old side at the compared
 *   patch set's head (`from`).
 *
 * Anything else (above the repo root, not an image type) gets null, the
 * still placeholder, and loads nothing. In the since view (`from`) the old
 * side is the compared patch set's, so a file the base lacks may still
 * have one.
 */
export function imageResolver(
	opts: ImageSideOpts & { revision: string },
): (src: string) => string | null {
	const lookup = sideLookup(opts);
	return (src) => {
		const { path, file } = lookup(src);
		if (path === null || !isImagePath(path)) return null;
		if (!file) {
			return treeBlobUrl(
				opts.revision,
				path,
				opts.side === "old" ? opts.from : undefined,
			);
		}
		if (file.lfs || file.submodule) return null;
		// The full diff's old side is the base. The since view's is the
		// compared patch set's (the server's interdiff), which may hold an
		// image the base lacks: the route answers for it.
		if (
			opts.side === "old" &&
			file.status === "added" &&
			opts.from === undefined
		) {
			return null;
		}
		if (opts.side === "new" && file.status === "deleted") return null;
		return blobUrl(opts.revision, file.index, opts.side, opts.from);
	};
}

/**
 * The review's changed image a src names on this side, for its change
 * control (renderBlocks' `imageChange`, CAR-268): the file's index, or
 * null for any other image (not changed in the PR, the same bytes on both
 * sides, an LFS pointer, a submodule, above the repo root).
 */
export function imageChange(
	opts: ImageSideOpts,
): (src: string) => number | null {
	const lookup = sideLookup(opts);
	return (src) => {
		const { file } = lookup(src);
		if (!file || !isImagePath(file.path)) return null;
		if (file.lfs || file.submodule || file.sameBlob) return null;
		return file.index;
	};
}

/**
 * Where an artifact's image on GitHub loads from (CAR-623): this server's,
 * as a browser can't (without a token GitHub answers 404). Only exactly a
 * user-attachments asset's URL; anything else is null, a remote image.
 */
export function githubAssetSrc(src: string): string | null {
	const id = assetIdOf(src);
	return id === null ? null : reviewApiPath(`/api/github-asset/${id}`);
}

/**
 * A remote image placeholder's URL, when a click may load it: http(s)
 * only, parsed as the browser would; null for anything else
 * (`javascript:`, `data:`, a relative or broken one).
 */
export function remoteImageUrl(raw: string | null): string | null {
	if (!raw) return null;
	try {
		const url = new URL(raw);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

/**
 * What an image that failed to load says (its still placeholder,
 * `stillImage`): in the since view, a removed image the compared patch
 * set doesn't have, "Not at this patch set": only one loaded from the old
 * side (blobUrl's `side=old` on the review's own blob route, or the tree
 * route's with `from`, CAR-268). Anything
 * else, the full diff's, a new side's, a remote one clicked to load:
 * "Not loaded" (CAR-318).
 */
export function failedImageWhy(src: string, from: number | undefined): string {
	if (from === undefined) return "Not loaded";
	const route = ownByteRoute(src);
	if (route === "blob" && sideOf(src) === "old") return "Not at this patch set";
	// The tree route's old side: the one with `from` (treeBlobUrl).
	if (
		route === "tree" &&
		new URL(src, window.location.href).searchParams.has("from")
	) {
		return "Not at this patch set";
	}
	return "Not loaded";
}

const sideOf = (src: string) =>
	new URL(src, window.location.href).searchParams.get("side");

/**
 * Which of the review's own byte routes `src` reads (bound to a review or
 * not, reviewApiPath): the blob route (blobUrl), the tree route
 * (treeBlobUrl), or neither (a remote image, not a URL).
 */
export function ownByteRoute(src: string): "blob" | "tree" | null {
	try {
		const url = new URL(src, window.location.href);
		if (url.origin !== window.location.origin) return null;
		if (/\/api\/(?:r\/[^/]+\/)?files\/\d+\/blob$/.test(url.pathname)) {
			return "blob";
		}
		if (/\/api\/(?:r\/[^/]+\/)?tree\/blob$/.test(url.pathname)) return "tree";
	} catch {
		// Not a URL: not one of ours.
	}
	return null;
}
