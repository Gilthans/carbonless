import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import type { ImageRegion } from "../../../../shared/imageRegion";
import { imageTypeOf, isImagePath } from "../../../../shared/imageTypes";
import type { FileView } from "../../../../shared/types";
import { blobUrl, rereadReview } from "../../../api";
import { imageMode } from "../../../viewSettings";
import { reloadStale, STALE_MESSAGE } from "../../useSetStates";
import { ImageCompare } from "./ImageCompare";
import { dimsText, ImageSingle, type Tone } from "./ImageSingle";
import { type DimsSide, ImageToolbar } from "./ImageToolbar";
import type { ImageRegions } from "./regions";

import { bytesPair, formatBytes } from "./stage";
import { type ImageSide, useImageSide } from "./useImageSide";

/** Side by side: both images, so a box can go to either (placeRegion). */
const BOTH = ["old", "new"] as const;
/**
 * The image renderer's view (spec "Unified view", "Side-by-side view",
 * "Edge cases"): its parts (ImageParts) in a ViewBox over `below`,
 * `DiffBody linesHidden`, which keeps the file's review rows and threads.
 * It shows; it never writes a review state.
 *
 * - Two versions: one stage with a slider or a fade (unified), or two
 *   single views (side-by-side; stacked on a phone).
 * - One version (added, deleted, renamed unchanged): a single view, with an
 *   "added"/"deleted" label and edge.
 * - Not decodable or too big: no stage; the binary rows below stand, and
 *   the toolbar keeps the byte sizes.
 * - Stale (the route's 409): the review is read again, as for a refused
 *   write; the new revision loads the image anew.
 * - Over the auto-load cap: a button loads it.
 */
export function ImageView(props: ImageProps & { below?: ReactNode }) {
	const [state, setState] = useState<ImageState>();
	return (
		<ViewBox
			image={state}
			top={<ImageParts {...props} onState={setState} />}
			below={props.below}
		/>
	);
}

/** What the image view shows: its stage, a button, a fallback or stale. */
export type ImageState =
	| "stale"
	| "fallback"
	| "waiting-tap"
	| "compare"
	| "single";

/**
 * The box a file's view and its rows share (FileDiff), whichever renderer
 * shows it: `top` (the view bar, or the image's toolbar and picture),
 * then `below` (the file's rows, DiffBody). The view bar pins over this
 * whole box, so it stays in reach while any of the file is on screen,
 * the rows under a picture included, and the stack's readers (viewBar.ts)
 * count it over them (CAR-345). One element type and slot for every
 * renderer, so a switch (Image, Binary, Text) keeps the rows mounted: a
 * thread opened under the picture stays open.
 * `image`: the image view's state, when the image shows (stale: none).
 */
export function ViewBox(props: {
	image?: ImageState | undefined;
	top: ReactNode;
	below: ReactNode;
}) {
	const shown = props.image !== undefined && props.image !== "stale";
	return (
		<div
			data-testid={shown ? "image-view" : undefined}
			data-image-state={shown ? props.image : undefined}
		>
			{props.top}
			{props.below}
		</div>
	);
}

interface ImageProps {
	/** What the view reads of the file (a rendered Markdown file's changed image too, CAR-268). */
	file: Pick<
		FileView,
		"index" | "path" | "status" | "sameBlob" | "oldSize" | "newSize"
	>;
	revision: string;
	/** The since view's patch set: its interdiff's sides. */
	from?: number;
	sideBySide: boolean;
	/**
	 * The view switch for the toolbar (FileDiff). Its shape is decided from
	 * the file's facts, so it shows the same in every state here (loading,
	 * waiting for a tap, can't show, stale, shown): nothing moves.
	 */
	view?: ReactNode;
	/** Region comments (CAR-165): the file's boxes, and drawing a new one. */
	regions?: ImageRegions;
}

/**
 * The image view's toolbar and what shows under it, for a ViewBox; its
 * state goes to `onState` (the box's attributes), before paint.
 */
export function ImageParts(
	props: ImageProps & { onState: (state: ImageState | undefined) => void },
) {
	const { file, revision, from, onState } = props;
	const view = props.view;
	// An extension crb doesn't know, shown as Image: the server checks the bytes.
	const sniff = !isImagePath(file.path);
	// An SVG with no width or height has no size of its own (stage.ts).
	const svg = imageTypeOf(file.path) === "image/svg+xml";
	// Only the since view may lack a side its status names (a 404 says so).
	const mayBeAbsent = from !== undefined;
	// The since view's old side is the interdiff's: it may exist for a file
	// the PR added (a 404 says it doesn't).
	const oldUrl =
		from !== undefined || file.status !== "added"
			? blobUrl(revision, file.index, "old", from, sniff)
			: null;
	const newUrl =
		file.status !== "deleted"
			? blobUrl(revision, file.index, "new", from, sniff)
			: null;
	// Both sides the same blob (a rename or a mode change only): the image
	// shows once. The since view's sides are the interdiff's: both show.
	const once = from === undefined && file.sameBlob === true;
	// The full diff's old size isn't the interdiff's old side's.
	const oldBytes = from === undefined ? file.oldSize : undefined;
	const queryClient = useQueryClient();
	// A first 409 reads the review again and asks once more (CAR-489).
	const reread = () => rereadReview(queryClient);
	const before = useImageSide(once ? null : oldUrl, oldBytes, true, {
		svg,
		mayBeAbsent,
		reread,
	});
	const after = useImageSide(newUrl, file.newSize, true, {
		svg,
		mayBeAbsent,
		reread,
	});
	const mode = imageMode.use();
	const [actual, setActual] = useState(false);
	// Draw mode (CAR-165): a drag on the image draws a box to comment on.
	const regions = props.regions;
	const canDraw = regions !== undefined && typeof regions.draw !== "string";
	const [drawingOn, setDrawing] = useState(false);
	const drawing = drawingOn && canDraw;
	useEffect(() => {
		if (!drawing) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setDrawing(false);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [drawing]);
	const onDrawn = (region: ImageRegion) => {
		setDrawing(false);
		if (regions && typeof regions.draw !== "string") regions.draw(region);
	};
	const regionProps = { regions, drawing, onDrawn };

	const stale = before.state === "stale" || after.state === "stale";
	useEffect(() => {
		if (stale) reloadStale(queryClient);
	}, [stale, queryClient]);

	const present = [before, after].filter((s) => s.state !== "missing");
	const failed = present.find(
		(s) => s.state === "undecodable" || s.state === "too-big",
	);
	const waiting = present.filter((s) => s.state === "waiting-tap");
	const shownBefore = before.state !== "missing" ? before : null;
	const shownAfter = after.state !== "missing" ? after : null;
	const bytes = bytesPair(
		shownBefore ? oldBytes : undefined,
		shownAfter ? file.newSize : undefined,
	);

	const dims: DimsSide[] = [];
	if (shownBefore) dims.push({ tone: "del", size: sizeOf(shownBefore) });
	if (shownAfter) dims.push({ tone: "add", size: sizeOf(shownAfter) });

	const compare = shownBefore !== null && shownAfter !== null;
	const state: ImageState = stale
		? "stale"
		: failed || present.length === 0
			? "fallback"
			: waiting.length > 0
				? "waiting-tap"
				: compare
					? "compare"
					: "single";
	useLayoutEffect(() => {
		onState(state);
		return () => onState(undefined);
	}, [state, onState]);
	// The same two parts in every state: the box's rows stay put.
	const frame = (toolbar: ReactNode, content: ReactNode) => (
		<>
			{toolbar}
			{content}
		</>
	);

	if (stale) {
		return frame(
			view && <ImageToolbar view={view} dims={[]} bytes="" />,
			<div className="border-line border-b p-3">
				<p
					role="status"
					className="rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-ink text-sm"
				>
					{STALE_MESSAGE}
				</p>
			</div>,
		);
	}

	if (failed || present.length === 0) {
		return frame(
			<ImageToolbar
				view={view}
				dims={[]}
				bytes={bytesPair(oldBytes, file.newSize)}
				failed={
					failed?.state === "too-big"
						? "Too big to show as an image"
						: "Can't show this as an image"
				}
			/>,
			null,
		);
	}

	if (waiting.length > 0) {
		const total =
			(before.state === "waiting-tap" ? (oldBytes ?? 0) : 0) +
			(after.state === "waiting-tap" ? (file.newSize ?? 0) : 0);
		return frame(
			<ImageToolbar view={view} dims={[]} bytes={bytes} />,
			<div className="flex justify-center p-3">
				<button
					type="button"
					onClick={() => {
						before.load();
						after.load();
					}}
					className="min-h-10 rounded-md border border-line-strong px-3 text-ink text-sm hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent"
				>
					Load image ({formatBytes(total)})
				</button>
			</div>,
		);
	}

	const single = shownAfter ?? shownBefore;
	const singleTone: Tone | undefined = once
		? undefined
		: shownAfter
			? "add"
			: "del";
	return frame(
		<ImageToolbar
			view={view}
			dims={once ? dims.filter((d) => d.tone === "add") : dims}
			bytes={once ? bytesPair(undefined, file.newSize) : bytes}
			actual={actual}
			onActual={setActual}
			{...(regions
				? {
						draw: {
							on: drawing,
							onToggle: () => setDrawing(!drawing),
							off: typeof regions.draw === "string" ? regions.draw : undefined,
						},
					}
				: {})}
		/>,
		// The stage's box: side by side goes by its width, not the rows'.
		<div className="@container border-line border-b">
			<div className="grid min-w-0 justify-items-center gap-2 p-3">
				{compare && !props.sideBySide && (
					<ImageCompare
						before={shownBefore}
						after={shownAfter}
						mode={mode}
						actual={actual}
						{...regionProps}
					/>
				)}
				{compare && props.sideBySide && (
					<div
						data-testid="image-side-by-side"
						className="grid w-full min-w-0 grid-cols-1 gap-3 @lg:grid-cols-2"
					>
						<ImageSingle
							side={shownBefore}
							alt="Before"
							tone="del"
							caption={caption("before", shownBefore, oldBytes)}
							actual={actual}
							regionSide="old"
							regionSides={BOTH}
							{...regionProps}
						/>
						<ImageSingle
							side={shownAfter}
							alt="After"
							tone="add"
							caption={caption("after", shownAfter, file.newSize)}
							actual={actual}
							regionSide="new"
							regionSides={BOTH}
							{...regionProps}
						/>
					</div>
				)}
				{!compare && single && (
					<div className="grid w-full min-w-0">
						<ImageSingle
							side={single}
							alt={
								singleTone === "add"
									? "Added image"
									: singleTone === "del"
										? "Deleted image"
										: "Image"
							}
							{...(singleTone
								? {
										tone: singleTone,
										label: singleTone === "add" ? "added" : "deleted",
									}
								: {})}
							actual={actual}
							regionSide={shownAfter ? "new" : "old"}
							{...regionProps}
						/>
					</div>
				)}
			</div>
		</div>,
	);
}

/** A side's size for the toolbar: undefined until it's ready. */
const sizeOf = (side: ImageSide) =>
	side.state === "ready" ? (side.size ?? { w: 0, h: 0 }) : undefined;

function caption(name: string, side: ImageSide, bytes: number | undefined) {
	const parts = [
		dimsText(side.state === "ready" ? side.size : undefined),
		bytes === undefined ? "" : formatBytes(bytes),
	].filter(Boolean);
	return { name, text: parts.join(" · ") };
}
