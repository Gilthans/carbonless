/**
 * Renderers: how a file's body is shown (spec "The renderer seam").
 * Today's `DiffBody` is the text and binary renderers as it is; the image
 * renderer shows the picture and leaves review rows and threads to
 * `DiffBody` with its lines hidden. A renderer changes only the view:
 * never clusters, review states or coverage (principle 2).
 */
import { isImagePath } from "../../../shared/imageTypes";
import { isMermaidPath } from "../../../shared/mermaidPath";
import type { FileSummary } from "../../../shared/types";
import { mapSetting } from "../../viewSettings";

export type RendererId = "text" | "binary" | "image" | "markdown" | "mermaid";

/** What a renderer reads of a file to claim it. */
export type RendererFile = Pick<
	FileSummary,
	"path" | "binary" | "submodule" | "lfs" | "markdownBlocks" | "markdownSkipped"
> & {
	/**
	 * Shown from its lines only (the since view's gone file, CAR-269: no
	 * image body): Image is never offered; Rendered still is, by its flag.
	 */
	linesOnly?: true;
};

export interface Renderer {
	id: RendererId;
	/** It shows `file` by default (the first that claims it does). */
	claims(file: RendererFile): boolean;
	/**
	 * How the reviewer ticks: the clusters one by one (`lines`), or one
	 * control for every unit of the file (`whole-file`, the header's
	 * action). The units themselves are the server's either way. A later
	 * non-text renderer (Markdown) may tick `lines` too.
	 */
	units: "lines" | "whole-file";
	/** The comment anchors it offers (later: `region`). */
	anchors: readonly ("file" | "lines" | "region")[];
}

/** An image path crb can draw: not an LFS pointer or a submodule. */
const drawable = (file: RendererFile) =>
	isImagePath(file.path) && !file.lfs && !file.submodule && !file.linesOnly;

/**
 * A Markdown file whose clusters the server cut at its blocks
 * (`markdownBlocks`: a Markdown path, both sides text under the cap; in the
 * since view, the since answer's flag): the Rendered view can box them.
 */
const renderable = (file: RendererFile) =>
	file.markdownBlocks === true && !file.binary && !file.lfs && !file.submodule;

/**
 * A Mermaid file whose sides are text (CAR-436): Rendered draws its
 * diagrams over its lines. In the since view's gone file too: its sides
 * are the blob route's, as any since file's.
 */
const diagram = (file: RendererFile) =>
	isMermaidPath(file.path) && !file.binary && !file.lfs && !file.submodule;

/** In claim order: the first that claims a file shows it. */
export const RENDERERS: readonly Renderer[] = [
	{
		id: "image",
		claims: drawable,
		units: "whole-file",
		anchors: ["file"],
	},
	{
		id: "markdown",
		claims: renderable,
		units: "lines",
		anchors: ["file", "lines"],
	},
	{
		id: "mermaid",
		claims: diagram,
		units: "lines",
		anchors: ["file", "lines"],
	},
	{
		id: "binary",
		claims: (file) => file.binary,
		units: "whole-file",
		anchors: ["file"],
	},
	{
		id: "text",
		claims: (file) => !file.binary,
		units: "lines",
		anchors: ["file", "lines"],
	},
];

/**
 * The renderers that can show `file` (the view switch: ViewSwitch), its
 * default first. Text is never offered
 * for a binary file (the server sends no lines for one); an LFS pointer or
 * a submodule shows as it does today, with no other choice.
 */
export function rendererChoices(file: RendererFile): RendererId[] {
	const plain: RendererId = file.binary ? "binary" : "text";
	if (file.lfs || file.submodule) return [plain];
	if (renderable(file)) return ["markdown", "text"];
	if (diagram(file)) return ["mermaid", "text"];
	if (file.linesOnly) return [plain];
	if (isImagePath(file.path)) return ["image", plain];
	// An unknown binary may be an image (the server checks its bytes).
	return file.binary ? ["binary", "image"] : ["text"];
}

/**
 * How `file` is shown: the reviewer's pick when the view switch offers it, else
 * the first renderer that claims the file, else text or binary.
 */
export function resolveRenderer(
	file: RendererFile,
	pick: RendererId | undefined,
): RendererId {
	if (pick !== undefined && rendererChoices(file).includes(pick)) return pick;
	return (
		RENDERERS.find((r) => r.claims(file))?.id ??
		(file.binary ? "binary" : "text")
	);
}

/**
 * A Mermaid file's mode, path → inline or split (this viewer, local
 * storage; CAR-436): Inline unless Side by side was picked for it.
 */
export const diagramModePicks = mapSetting<"inline" | "split">(
	"crb.files.diagramMode",
	["inline", "split"],
);

/** The reviewer's picks, path → renderer id (this viewer, local storage). */
export const rendererPicks = mapSetting<RendererId>("crb.files.renderer", [
	"text",
	"binary",
	"image",
	"markdown",
	"mermaid",
]);

/**
 * The file as the renderers read it in the view shown: in the since view
 * (`since`: the since answer's entry for it, once in), Rendered is offered
 * by the since answer's `markdownBlocks` (its pieces are cut at blocks),
 * not the full diff's: a patch set over the cap is cut on one side only.
 * Until the answer is in, the full diff's flag stands in.
 */
export function rendererFileIn(
	file: RendererFile,
	since: { markdownBlocks?: true; markdownSkipped?: "size" } | undefined,
): RendererFile {
	if (since === undefined) return file;
	const { markdownBlocks: _, markdownSkipped: __, ...rest } = file;
	return {
		...rest,
		...(since.markdownBlocks ? { markdownBlocks: true as const } : {}),
		...(since.markdownSkipped
			? { markdownSkipped: since.markdownSkipped }
			: {}),
	};
}
