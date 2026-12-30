import {
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { RegionSide } from "../../../../shared/imageRegion";
import { readyGeometry, Stage, StageImage } from "./ImageSingle";
import {
	boxCovered,
	DrawLayer,
	type ImageRegions,
	RegionLayer,
	type ShownBox,
} from "./regions";
import type { Size } from "./stage";
import type { ImageSide } from "./useImageSide";

export type CompareMode = "slider" | "fade";

/**
 * Both versions on one stage (the unified view). Slider: after underneath,
 * before on top, each clipped at the handle; a range stretched over the
 * stage drags it (keys too). At 1:1 a swipe scrolls the stage's frame
 * instead, and only a 44px grip on the handle drags it. Fade: a range above the stage sets the before
 * image's opacity. The stage is the larger width by the larger height,
 * each image at its own size, pinned top-left (stage.ts).
 */
export function ImageCompare(props: {
	before: ImageSide;
	after: ImageSide;
	mode: CompareMode;
	actual: boolean;
	/** Region comments (CAR-165): each side's boxes. */
	regions?: ImageRegions | undefined;
	oldBoxes?: readonly ShownBox[];
	newBoxes?: readonly ShownBox[];
}) {
	const { before, after, mode, regions } = props;
	const [split, setSplit] = useState(50);
	const [fade, setFade] = useState(50);
	const geometry = readyGeometry(before, after);
	const ready = geometry !== null;
	const slider = mode === "slider";
	const box = useRef<HTMLDivElement>(null);
	// On a small stage the corner tags would cover the picture: they go
	// above it, in a row of their own.
	const small = useSmallStage(box);
	const tagsAbove = ready && slider && small;
	// Boxes and drawing need pixel sizes (an SVG with none has no boxes).
	const sized = geometry?.sized === true;
	const sizeOf = (s: ImageSide): Size | undefined =>
		sized && s.size && s.size.w > 0 && s.size.h > 0 ? s.size : undefined;
	// Fade: the more opaque side's boxes (after at 50%).
	const fadeSide: RegionSide = fade < 50 ? "old" : "new";
	const all = { from: 0, to: 100 };
	const none = { from: 0, to: 0 };
	const oldShown = slider
		? { from: 0, to: split }
		: fadeSide === "old"
			? all
			: none;
	const newShown = slider
		? { from: split, to: 100 }
		: fadeSide === "new"
			? all
			: none;
	// A comment asked for (its badge, a link): the slider or the fade makes
	// way for its box, once.
	const reveal = regions?.reveal;
	const onRevealed = regions?.onRevealed;
	const { oldBoxes = [], newBoxes = [] } = props;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once per request.
	useEffect(() => {
		if (!reveal || !geometry) return;
		const old = oldBoxes.find((b) => b.key === reveal);
		const box = old ?? newBoxes.find((b) => b.key === reveal);
		if (box && boxCovered(box.region, geometry, old ? oldShown : newShown)) {
			const { x, w } = box.region;
			if (!slider) setFade(old ? 0 : 100);
			else if (old) setSplit(Math.ceil(((x + w) / geometry.w) * 100));
			else setSplit(Math.floor((x / geometry.w) * 100));
		}
		onRevealed?.();
	}, [reveal, geometry === null]);
	const drawOn = (side: RegionSide) => {
		const size = sizeOf(side === "old" ? before : after);
		const commit = regions?.commits[side];
		return size && commit ? { side, size, commit } : null;
	};
	return (
		<div ref={box} className="grid w-full min-w-0 justify-items-center gap-1">
			{tagsAbove && (
				<div
					data-testid="image-tags"
					className="flex items-center gap-3 font-semibold text-xs leading-none"
				>
					<span className="text-del-ink">before</span>
					<span className="text-add-ink">after</span>
				</div>
			)}
			{/* Above the image: a comment's bubble starts at its box or lower,
			    so it never covers this. */}
			{ready && !slider && (
				<div className="flex w-full max-w-lg items-center gap-2.5 text-xs">
					<span className="font-semibold text-del-ink">before</span>
					<input
						type="range"
						min={0}
						max={100}
						step={1}
						value={fade}
						onChange={(e) => setFade(Number(e.currentTarget.value))}
						aria-label="Fade before to after"
						className="h-10 min-w-0 flex-1 accent-accent"
					/>
					<span className="font-semibold text-add-ink">after</span>
				</div>
			)}
			<Stage geometry={geometry} actual={props.actual}>
				{/* Slider: each side of the handle shows only its own image. */}
				<div
					data-testid="image-after-layer"
					className="absolute inset-0"
					style={slider ? { clipPath: `inset(0 0 0 ${split}%)` } : {}}
				>
					<StageImage
						side={after}
						alt="After"
						geometry={geometry}
						rect={geometry?.after}
					/>
				</div>
				<div
					data-testid="image-before-layer"
					className="absolute inset-0"
					style={
						slider
							? { clipPath: `inset(0 ${100 - split}% 0 0)` }
							: { opacity: 1 - fade / 100 }
					}
				>
					<StageImage
						side={before}
						alt="Before"
						geometry={geometry}
						rect={geometry?.before}
					/>
				</div>
				{ready && slider && (
					<>
						<div
							aria-hidden
							data-testid="image-split-handle"
							className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-ink shadow-control"
							style={{ left: `${split}%` }}
						>
							<span className="absolute top-1/2 left-1/2 h-8 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink shadow-control" />
						</div>
						{!small && (
							<>
								<span className="pointer-events-none absolute top-1.5 left-1.5 rounded bg-canvas/85 px-1.5 py-1 font-semibold text-del-ink text-xs leading-none">
									before
								</span>
								<span className="pointer-events-none absolute top-1.5 right-1.5 rounded bg-canvas/85 px-1.5 py-1 font-semibold text-add-ink text-xs leading-none">
									after
								</span>
							</>
						)}
						<input
							type="range"
							min={0}
							max={100}
							step={1}
							value={split}
							onChange={(e) => setSplit(Number(e.currentTarget.value))}
							aria-label="Before/after split"
							aria-valuetext={`${split}% before`}
							style={{ touchAction: "pan-y" }}
							// At 1:1 a swipe scrolls the image: only the grip drags.
							className={`absolute inset-0 m-0 h-full w-full cursor-ew-resize opacity-0 ${
								props.actual ? "pointer-events-none" : ""
							}`}
						/>
						{props.actual && (
							<div
								aria-hidden
								data-testid="image-split-grip"
								className="absolute inset-y-0 w-11 -translate-x-1/2 cursor-ew-resize touch-none"
								style={{ left: `${split}%` }}
								onPointerDown={(e) => {
									e.currentTarget.setPointerCapture(e.pointerId);
									e.preventDefault();
								}}
								onPointerMove={(e) => {
									const grip = e.currentTarget;
									if (!grip.hasPointerCapture(e.pointerId)) return;
									const stage = grip.parentElement?.getBoundingClientRect();
									if (!stage || stage.width === 0) return;
									const at = ((e.clientX - stage.left) / stage.width) * 100;
									setSplit(Math.round(Math.min(100, Math.max(0, at))));
								}}
							/>
						)}
					</>
				)}
				{ready && sized && regions?.comment.picking && (
					<DrawLayer
						geometry={geometry}
						sideAt={(x) =>
							drawOn(slider ? (x * 100 < split ? "old" : "new") : fadeSide)
						}
						onDrawn={regions.onDrawn}
					/>
				)}
				{ready && sized && regions && (
					<>
						<RegionLayer
							boxes={oldBoxes}
							geometry={geometry}
							side="old"
							regions={regions}
							shown={oldShown}
						/>
						<RegionLayer
							boxes={newBoxes}
							geometry={geometry}
							side="new"
							regions={regions}
							shown={newShown}
						/>
					</>
				)}
			</Stage>
		</div>
	);
}

/**
 * Below this shown size (CSS px) the two corner tags, about 50 × 20 each,
 * would cover much of the picture.
 */
const SMALL_STAGE = { w: 240, h: 96 };

/** The stage inside `box` is shown smaller than SMALL_STAGE (measured). */
function useSmallStage(box: RefObject<HTMLDivElement | null>): boolean {
	const [small, setSmall] = useState(false);
	useLayoutEffect(() => {
		const stage = box.current?.querySelector<HTMLElement>(
			'[data-testid="image-stage"]',
		);
		if (!stage) return;
		const measure = () => {
			const { width, height } = stage.getBoundingClientRect();
			// Not laid out (jsdom, a hidden tab): keep the tags in the stage.
			if (width === 0 && height === 0) return;
			setSmall(width < SMALL_STAGE.w || height < SMALL_STAGE.h);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(stage);
		return () => observer.disconnect();
	}, [box]);
	return small;
}
