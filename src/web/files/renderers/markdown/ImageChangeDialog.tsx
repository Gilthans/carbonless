import { GitCompareIcon, XIcon } from "@primer/octicons-react";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import {
	type CSSProperties,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { blobUrl, fetchFollowing } from "../../../api";
import { SpinnerIcon } from "../../../Spinner";
import { Tooltip, TooltipLayer } from "../../../Tooltip";
import { ImageParts, type ImageState, ViewBox } from "../image/ImageView";
import type { ImageFile } from "./images";

/**
 * A changed image's change in this PR (CAR-268), opened from the control
 * beside it in a rendered Markdown file: the image view's own parts
 * (ImageParts: before and after on one stage with the slider or fade, side
 * by side when the diff is; an added or deleted one alone) for that file.
 * Never the default: the document shows each image at its revision.
 *
 * It opens on the PR's change, base to head, in both views (the owner:
 * "an option to load a specific image change in this PR"). In the since
 * view, when the image also changed since the compared patch set, "Since
 * PS n" offers that change too (the interdiff's sides); when it didn't,
 * that choice is off ("Unchanged since PS n"), so two identical pictures
 * never show as a change. Whether it changed is read from the blob
 * route's ETags (the blob ids) of the interdiff's two sides.
 *
 * A modal dialog; Escape, the backdrop and ✕ close it, focus going back
 * to the control. It only shows: nothing here marks anything.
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
	const [since, setSince] = useState(false);
	const titleId = useId();
	const { from } = props;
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
					{from !== undefined && (
						<SinceChoice
							file={file}
							revision={props.revision}
							from={from}
							since={since}
							onSince={setSince}
						/>
					)}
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
				<div
					data-testid="md-image-change-body"
					// The image view's bar pins below the page's sticky bars
					// (VIEW_BAR's offsets); here its scroll box is the dialog's
					// own, so they're none: it sits at the top, over no picture.
					style={NO_PAGE_BARS}
					className="min-h-0 flex-1 overflow-y-auto"
				>
					<ViewBox
						image={state}
						top={
							<ImageParts
								// Each scope its own sides from the start.
								key={since ? "since" : "pr"}
								file={file}
								revision={props.revision}
								{...(since && from !== undefined ? { from } : {})}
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

/** The page's sticky offsets (`--app-header`, `--files-bar`, `--file-head`), zeroed. */
const NO_PAGE_BARS = {
	"--app-header": "0px",
	"--files-bar": "0px",
	"--file-head": "0px",
} as CSSProperties;

/** Whether the image changed since patch set `from`: its interdiff's sides differ. */
type SinceChange = "changed" | "unchanged";

/**
 * The interdiff's two sides of `index` compared by their blob ids (the
 * blob route's ETag, HEAD: no bytes). A side the patch set or the head
 * lacks (404) differs from one it has; both lacking is unchanged. Anything
 * else (an error, no ETag) reads as changed: the choice stays offered.
 */
async function sinceChange(
	client: QueryClient,
	revision: string,
	index: number,
	from: number,
): Promise<SinceChange> {
	const side = async (s: "old" | "new") => {
		// A 409 reads the review again and asks once more (CAR-489).
		const res = await fetchFollowing(
			client,
			blobUrl(revision, index, s, from),
			{
				method: "HEAD",
			},
		);
		if (res.status === 404) return "none";
		return res.ok ? (res.headers.get("etag") ?? null) : null;
	};
	const [old, now] = await Promise.all([side("old"), side("new")]);
	return old !== null && old === now ? "unchanged" : "changed";
}

/**
 * The dialog's two scopes in the since view: This PR (base to head, the
 * default) and Since PS n, offered only when the image changed since. One
 * slot of a fixed width: while the answer is pending a spinner lies over
 * it (nothing moves), then the choice, or a still "unchanged" mark.
 */
function SinceChoice(props: {
	file: ImageFile;
	revision: string;
	from: number;
	since: boolean;
	onSince: (since: boolean) => void;
}) {
	const { file, revision, from } = props;
	const change = useQuery({
		queryKey: ["md-image-since", revision, file.index, from],
		queryFn: ({ client }) => sinceChange(client, revision, file.index, from),
		retry: false,
		staleTime: Number.POSITIVE_INFINITY,
	});
	const label = `Since PS${from}`;
	const segment =
		"relative flex h-10 shrink-0 items-center justify-center rounded-md px-2 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-accent";
	const on = "bg-pressed text-ink";
	const off = "text-muted hover:bg-overlay hover:text-ink";
	return (
		// biome-ignore lint/a11y/useSemanticElements: a toggle pair in the dialog's header, not a form's fieldset.
		<div
			role="group"
			aria-label="Which change"
			data-testid="md-image-scope"
			className="flex shrink-0 items-center gap-0.5"
		>
			<button
				type="button"
				aria-pressed={!props.since}
				onClick={() => props.onSince(false)}
				className={`${segment} ${props.since ? off : on}`}
			>
				This PR
			</button>
			{change.isPending ? (
				<span
					role="status"
					aria-label={`Checking ${label}`}
					aria-busy="true"
					data-testid="md-image-since-pending"
					className={`${segment} text-muted`}
				>
					<span className="invisible">{label}</span>
					<SpinnerIcon className="absolute" />
				</span>
			) : change.data === "unchanged" ? (
				<Tooltip content={`Unchanged since PS${from}`} describe={false}>
					{(trigger) => (
						<span
							{...trigger}
							role="img"
							aria-label={`Unchanged since PS${from}`}
							data-testid="md-image-since-unchanged"
							// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
							tabIndex={0}
							className={`${segment} text-faint line-through`}
						>
							{label}
						</span>
					)}
				</Tooltip>
			) : (
				<button
					type="button"
					aria-pressed={props.since}
					onClick={() => props.onSince(true)}
					className={`${segment} ${props.since ? on : off}`}
				>
					{label}
				</button>
			)}
		</div>
	);
}
