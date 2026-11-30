import { GitCompareIcon, XIcon } from "@primer/octicons-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Tooltip, TooltipLayer } from "../../../Tooltip";
import { ImageParts, type ImageState, ViewBox } from "../image/ImageView";
import type { ImageFile } from "./images";

/**
 * A changed image's change in this PR (CAR-268), opened from the control
 * beside it in a rendered Markdown file: the image view's own parts
 * (ImageParts: before and after on one stage with the slider or fade, side
 * by side when the diff is; an added or deleted one alone) for that file,
 * in the full diff's or the since view's sides (`from`). Never the
 * default: the document shows each image at its revision. A modal dialog;
 * Escape, the backdrop and ✕ close it, focus going back to the control.
 * It only shows: nothing here marks anything.
 */
export function ImageChangeDialog(props: {
	file: ImageFile;
	revision: string;
	from?: number;
	sideBySide: boolean;
	onClose: () => void;
}) {
	const { file, onClose } = props;
	const dialog = useRef<HTMLDialogElement | null>(null);
	const [layer, setLayer] = useState<HTMLDialogElement | null>(null);
	const setDialog = useCallback((el: HTMLDialogElement | null) => {
		dialog.current = el;
		setLayer(el);
	}, []);
	const [state, setState] = useState<ImageState>();
	const titleId = useId();
	useEffect(() => {
		const d = dialog.current;
		if (!d) return;
		const back = document.activeElement;
		if (typeof d.showModal === "function") d.showModal();
		else d.setAttribute("open", "");
		return () => {
			if (d.hasAttribute("open")) {
				if (typeof d.close === "function") d.close();
				else d.removeAttribute("open");
			}
			if (back instanceof HTMLElement && back.isConnected) back.focus();
		};
	}, []);
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the backdrop's click; Escape (cancel) and ✕ close it from the keyboard.
		<dialog
			ref={setDialog}
			aria-labelledby={titleId}
			data-testid="md-image-change"
			onCancel={(e) => {
				e.preventDefault();
				onClose();
			}}
			onClick={(e) => {
				if (e.target === dialog.current) onClose();
			}}
			className="m-auto max-h-[90dvh] w-[min(56rem,calc(100vw-1rem))] max-w-none overflow-hidden rounded-xl border border-edge bg-surface p-0 text-ink shadow-float backdrop:bg-canvas/70 backdrop:backdrop-blur-[2px] open:flex open:flex-col"
		>
			<TooltipLayer.Provider value={layer}>
				<div className="flex shrink-0 items-center gap-2 border-line border-b py-1 pr-1 pl-3">
					<GitCompareIcon
						size={16}
						aria-hidden
						className="shrink-0 text-accent"
					/>
					<h2
						id={titleId}
						className="min-w-0 flex-1 truncate font-mono text-ink text-sm"
						title={file.path}
					>
						{file.path}
					</h2>
					<Tooltip content="Close" describe={false}>
						{(trigger) => (
							<button
								{...trigger}
								type="button"
								aria-label="Close"
								onClick={onClose}
								className="flex size-10 shrink-0 items-center justify-center rounded-md text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
							>
								<XIcon size={16} aria-hidden />
							</button>
						)}
					</Tooltip>
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto">
					<ViewBox
						image={state}
						top={
							<ImageParts
								file={file}
								revision={props.revision}
								{...(props.from === undefined ? {} : { from: props.from })}
								sideBySide={props.sideBySide}
								onState={setState}
							/>
						}
						below={null}
					/>
				</div>
			</TooltipLayer.Provider>
		</dialog>
	);
}
