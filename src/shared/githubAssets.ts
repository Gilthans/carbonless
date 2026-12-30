import { imageTypeOf, sniffRaster } from "./imageTypes.js";

/**
 * GitHub's user-attachments assets (CAR-623): where the images of GitHub's
 * PR artifacts live, GitHub's artifacts being text. A body is GitHub's,
 * untrusted: an asset is matched exactly, only its id is ever taken from
 * it, and its URL is built from that id.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ASSET_ID = new RegExp(`^${UUID}$`);
const ASSET_PREFIX = "https://github.com/user-attachments/assets/";

export const isAssetId = (id: unknown): id is string =>
	typeof id === "string" && ASSET_ID.test(id);

export const assetUrl = (id: string): string => `${ASSET_PREFIX}${id}`;

/** The asset `url` is, when it is exactly an asset's URL; else null. */
export function assetIdOf(url: string): string | null {
	if (!url.startsWith(ASSET_PREFIX)) return null;
	const id = url.slice(ASSET_PREFIX.length);
	return isAssetId(id) ? id : null;
}

/** What GitHub takes as an image upload (gh's `--attach`): never AVIF, BMP or ICO. */
const UPLOAD_TYPES: ReadonlySet<string> = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/svg+xml",
]);

export const isGithubImageType = (mediaType: string): boolean =>
	UPLOAD_TYPES.has(mediaType);

/** The image type a GitHub artifact named `name` reads as, else null. */
export function githubImageTypeOf(name: string): string | null {
	const type = imageTypeOf(name);
	return type !== null && isGithubImageType(type) ? type : null;
}

/** Why a file of `mediaType` can't sync to GitHub, or null when it can. */
export function syncRefusal(mediaType: string): string | null {
	if (mediaType === "text/markdown" || isGithubImageType(mediaType)) {
		return null;
	}
	return mediaType.startsWith("image/")
		? "GitHub takes PNG, JPEG, GIF, WebP and SVG images only"
		: "Only Markdown and images sync to GitHub";
}

/** `text` as an image's alt text that reads back as it is. */
const escapeAlt = (text: string): string =>
	text.replace(/[\\`*_[\]<>&~]/g, "\\$&").replace(/[\r\n]+/g, " ");

/** The body of a pushed image artifact: that one image, its name as alt text. */
export const githubImageBody = (name: string, assetId: string): string =>
	`![${escapeAlt(name)}](${assetUrl(assetId)})`;

/** `![alt](url)`, a title allowed. */
const MARKDOWN_IMAGE = /^!\[(?:\\.|[^\]\\\n])*\]\((\S+?)(?: "[^"\n]*")?\)$/;
/** GitHub's own editor writes `<img … src="url" />`. */
const HTML_IMAGE = /^<img((?:\s+[a-zA-Z-]+="[^"<>]*")+)\s*\/?>$/;

/**
 * The asset a body is, when it is just that one image (Markdown's form, or
 * the `<img>` GitHub's editor writes); else null: any other text there
 * makes it a Markdown artifact.
 */
export function singleAssetImage(body: string): string | null {
	const text = body.trim();
	const md = MARKDOWN_IMAGE.exec(text)?.[1];
	if (md !== undefined) return assetIdOf(md);
	const attributes = HTML_IMAGE.exec(text)?.[1];
	if (attributes === undefined) return null;
	const srcs = [...attributes.matchAll(/\s([a-zA-Z-]+)="([^"]*)"/g)].filter(
		(a) => a[1]?.toLowerCase() === "src",
	);
	return srcs.length === 1 ? assetIdOf(srcs[0]?.[2] ?? "") : null;
}

/** Past a byte-order mark, comments, the XML declaration and a doctype. */
function firstElement(text: string): string {
	let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	for (;;) {
		while (/\s/.test(text.charAt(at))) at++;
		if (!text.startsWith("<!", at) && !text.startsWith("<?", at)) {
			return text.slice(at, at + 5);
		}
		const end = text.startsWith("<!--", at) ? "-->" : ">";
		let from = at + 2;
		// A doctype's internal subset (`[ <!ENTITY …> ]`, as Illustrator
		// writes) holds `>`s of its own: past its `]` first.
		const subset = end === ">" ? text.indexOf("[", from) : -1;
		if (subset >= 0 && subset < text.indexOf(">", from)) {
			const closing = /\]\s*>/g;
			closing.lastIndex = subset;
			from = closing.exec(text)?.index ?? text.length;
		}
		const close = text.indexOf(end, from);
		if (close < 0) return "";
		at = close + end.length;
	}
}

/**
 * The image type of an asset's bytes, for serving it: a raster one by its
 * signature, SVG by its root element; null for anything else.
 */
export function assetImageType(bytes: Uint8Array): string | null {
	const raster = sniffRaster(bytes.subarray(0, 16));
	if (raster !== null) return raster;
	const head = bytes.subarray(0, 64 * 1024);
	if (head.includes(0)) return null;
	const root = firstElement(new TextDecoder().decode(head));
	return /^<svg[\s/>]/.test(root) ? "image/svg+xml" : null;
}
