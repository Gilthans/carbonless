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
import { TABLE_MAX_BYTES, tableDelimiter } from "./table/csv";

export type RendererId =
	| "text"
	| "binary"
	| "image"
	| "markdown"
	| "mermaid"
	| "table";

/** What a renderer reads of a file to claim it. */
export type RendererFile = Pick<
	FileSummary,
	| "path"
	| "binary"
	| "submodule"
	| "lfs"
	| "markdownBlocks"
	| "markdownSkipped"
	| "oldSize"
	| "newSize"
> & {
	/**
	 * Shown from its lines only (the since view's gone file, CAR-269: no
	 * image body): Image is never offered; Rendered still is, by its flag.
	 */
	linesOnly?: true;
	/**
	 * A card that shows one chapter's part of the file, not all of it
	 * (CAR-537): its lines only, as text, whatever else could show it.
	 */
	partOnly?: true;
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
	/** The comment anchors it offers (`region`: a box on an image, CAR-165). */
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

/**
 * A `.csv` or `.tsv` text file (CAR-437): the Table view shows its lines
 * as cells, Text's rows otherwise (DiffBody). Over the cap on either side
 * (`tableTooLarge`), it stays in Text.
 */
const tabular = (file: RendererFile) =>
	tableDelimiter(file.path) !== null &&
	!file.binary &&
	!file.lfs &&
	!file.submodule;

/** A table file with a side over TABLE_MAX_BYTES: Table is shown disabled, saying why. */
export const tableTooLarge = (file: RendererFile) =>
	tabular(file) &&
	((file.oldSize ?? 0) > TABLE_MAX_BYTES ||
		(file.newSize ?? 0) > TABLE_MAX_BYTES);

const tableable = (file: RendererFile) => tabular(file) && !tableTooLarge(file);

/** In claim order: the first that claims a file shows it. */
export const RENDERERS: readonly Renderer[] = [
	{
		id: "image",
		claims: drawable,
		units: "whole-file",
		// A region: a box drawn on either side, a file comment on GitHub (CAR-165).
		anchors: ["file", "region"],
	},
	{
		id: "markdown",
		claims: renderable,
		units: "lines",
		anchors: ["file", "lines"],
	},
	{
		// The diagram alone (no rows under it): one tick for the file, as
		// an image's; Text ticks line by line (CAR-436, owner QA 2).
		id: "mermaid",
		claims: diagram,
		units: "whole-file",
		anchors: ["file"],
	},
	{
		id: "table",
		claims: tableable,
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
	if (file.partOnly || file.lfs || file.submodule) return [plain];
	if (renderable(file)) return ["markdown", "text"];
	if (diagram(file)) return ["mermaid", "text"];
	if (tableable(file)) return ["table", "text"];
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
	if (file.partOnly) return file.binary ? "binary" : "text";
	return (
		RENDERERS.find((r) => r.claims(file))?.id ??
		(file.binary ? "binary" : "text")
	);
}

/** The reviewer's picks, path → renderer id (this viewer, local storage). */
export const rendererPicks = mapSetting<RendererId>("crb.files.renderer", [
	"text",
	"binary",
	"image",
	"markdown",
	"mermaid",
	"table",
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
