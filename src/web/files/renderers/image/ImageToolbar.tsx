import {
	AlertIcon,
	CommentIcon,
	EyeClosedIcon,
	EyeIcon,
	ScreenFullIcon,
	ScreenNormalIcon,
} from "@primer/octicons-react";
import type { ReactNode } from "react";
import { LabeledIcon } from "../../../overview/parts";
import { SkeletonBar } from "../../../Spinner";
import { Tooltip } from "../../../Tooltip";
import { ICON_BUTTON, VIEW_BAR } from "../ViewSwitch";
import { Slot } from "./bubbles";
import { dimsText, TONE_TEXT, type Tone } from "./ImageSingle";
import type { ImageRegions } from "./regions";
import type { Size } from "./stage";

/** One side's dimensions in the toolbar: its size, or pending. */
export interface DimsSide {
	tone: Tone;
	/** undefined: still loading. */
	size: Size | undefined;
}

/**
 * The image view's toolbar: the view switch (Slider, Fade, the other
 * renderers: renderers/ViewSwitch), the dimensions (before red, after green; a skeleton until they're known)
 * and byte sizes, and Fit / 1:1.
 */
export function ImageToolbar(props: {
	/** The view switch (ViewSwitch), at its start. */
	view?: ReactNode;
	/** The sides whose dimensions show; none when no image is shown. */
	dims: DimsSide[];
	bytes: string;
	/** The image couldn't be shown: say so beside the sizes. */
	failed?: string;
	actual?: boolean;
	onActual?: (actual: boolean) => void;
	/** The file's comments over the image (CAR-165): Comment, and hiding them. */
	comments?: ImageRegions | undefined;
	/** How many comments the image has to hide. */
	count?: number;
}) {
	const { comments, count = 0 } = props;
	const off = comments?.comment.off;
	const hiding = comments?.hidden === true;
	const pending = props.dims.some((d) => d.size === undefined);
	const known = props.dims.filter((d) => dimsText(d.size) !== "");
	return (
		<div data-view-bar className={VIEW_BAR}>
			{props.view}
			<span className="flex-1" />
			{props.failed && (
				<span className="flex h-10 w-10 items-center justify-center">
					<LabeledIcon
						icon={AlertIcon}
						label={props.failed}
						className="text-warn"
					/>
				</span>
			)}
			<span
				data-testid="image-dims"
				// On a phone in a row of their own, under the buttons.
				className="flex min-w-0 flex-wrap items-center gap-x-1 font-mono text-faint text-xs tabular-nums max-sm:order-1 max-sm:w-full"
			>
				{pending ? (
					<SkeletonBar className="w-24" />
				) : (
					known.map((d, i) => (
						<span key={d.tone} className="contents">
							{i > 0 && <span aria-hidden>→</span>}
							{i > 0 && <span className="sr-only">to</span>}
							<span className={TONE_TEXT[d.tone]}>{dimsText(d.size)}</span>
						</span>
					))
				)}
				{props.bytes && (
					<span>
						{(pending || known.length > 0) && "· "}
						{props.bytes}
					</span>
				)}
			</span>
			{comments && count > 0 && (
				<Tooltip
					content={hiding ? "Show comments" : "Hide comments"}
					describe={false}
					dismissKey={hiding}
				>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							data-testid="image-hide-comments"
							aria-label={hiding ? `Show comments (${count})` : "Hide comments"}
							aria-pressed={hiding}
							onClick={() => comments.onHidden(!hiding)}
							className={`${ICON_BUTTON} min-w-10 gap-1 rounded-md ${hiding ? "w-auto px-2" : ""}`}
						>
							{hiding ? (
								<EyeClosedIcon aria-hidden size={16} />
							) : (
								<EyeIcon aria-hidden size={16} />
							)}
							{hiding && (
								<span
									aria-hidden
									className="font-semibold text-xs tabular-nums"
								>
									{count}
								</span>
							)}
						</button>
					)}
				</Tooltip>
			)}
			{comments && (
				<Tooltip content={off ?? "Comment"} describe={off !== undefined}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							ref={(el) => {
								trigger.ref(el);
								comments.comment.button.current = el;
							}}
							data-testid="image-comment"
							aria-label="Comment"
							aria-pressed={comments.comment.picking}
							aria-disabled={off !== undefined || undefined}
							onClick={() => {
								if (off === undefined) comments.comment.onPress();
							}}
							className={`${ICON_BUTTON} rounded-md aria-disabled:cursor-not-allowed aria-disabled:text-faint aria-disabled:hover:bg-transparent`}
						>
							<CommentIcon aria-hidden size={16} />
						</button>
					)}
				</Tooltip>
			)}
			{props.onActual && (
				<Tooltip
					content={props.actual ? "Fit to width" : "Actual size (1:1)"}
					describe={false}
					dismissKey={props.actual}
				>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Actual size"
							aria-pressed={props.actual ?? false}
							onClick={() => props.onActual?.(!props.actual)}
							className={`${ICON_BUTTON} rounded-md`}
						>
							{props.actual ? (
								<ScreenNormalIcon aria-hidden size={20} />
							) : (
								<ScreenFullIcon aria-hidden size={20} />
							)}
						</button>
					)}
				</Tooltip>
			)}
			{comments?.bar && (
				// Under the buttons, pinned with them: in sight with the image
				// however far down it the reader is.
				<Slot
					take={comments.slot("bar")}
					className="order-2 max-h-[45dvh] w-full space-y-2 overflow-y-auto overscroll-contain pb-1"
				/>
			)}
		</div>
	);
}
