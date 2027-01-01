import {
	AlertIcon,
	BeakerIcon,
	CheckIcon,
	CommentIcon,
	DotFillIcon,
	FileIcon,
	ImageIcon,
	LinkExternalIcon,
	PaperclipIcon,
	QuestionIcon,
	QuoteIcon,
	XIcon,
} from "@primer/octicons-react";
import { type MouseEvent, type ReactNode, useId, useState } from "react";
import type { Source } from "../../shared/triage";
import { useCodeLinkRouter } from "../agent/useCodeLinkRouter";
import type { FilesSearch } from "../files/landing";
import { SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";
import {
	type SourceAt,
	type SourceFacts,
	type SourceTarget,
	sourceTarget,
	type Thumb,
} from "./sourceTarget";

const CHIP =
	"inline-flex min-h-10 max-w-full min-w-0 items-center gap-1.5 rounded-md border bg-canvas px-2.5 text-xs focus-visible:outline-2 focus-visible:outline-accent";
const LINKED = "hover:bg-overlay hover:text-ink";
const TONE = {
	passing: "border-ok/40 text-ok",
	failing: "border-bad/40 text-bad",
	pending: "border-warn/40 text-warn",
	none: "border-line text-ink-soft",
	failed: "border-bad/40 text-bad",
} as const;
/** A thumbnail's slot: this size whatever it holds, so an answer moves nothing. */
const SLOT =
	"flex h-20 w-36 max-w-full shrink-0 items-center justify-center overflow-hidden rounded-sm border border-line bg-raised text-muted";

/** What a file chip's name adds to its label while it isn't a ready link: heard by a screen reader. */
const STATE_NAME = {
	ready: "",
	pending: ": Reading",
	failed: ": Couldn't be read",
	missing: ": Not found",
} as const;

/** The test files get the beaker, as in the mockups. */
const isTest = (path: string) =>
	/(^|[/._-])(tests?|spec|e2e)([/._-]|$)/i.test(path);

const plainClick = (e: MouseEvent) =>
	e.button === 0 && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);

function ThumbSlot(props: { thumb: Thumb; name: string }): ReactNode {
	const { thumb } = props;
	// The address that failed: a new (signed) one is tried afresh.
	const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
	const broken = brokenSrc !== null && brokenSrc === thumb.src;
	return (
		<span data-testid="thumb-slot" data-state={thumb.state} className={SLOT}>
			{thumb.state === "pending" ? (
				<SpinnerIcon size={16} />
			) : thumb.state === "failed" ? (
				<AlertIcon size={16} className="text-bad" />
			) : thumb.state === "ready" && thumb.src && !broken ? (
				<img
					src={thumb.src}
					alt={`Preview of ${props.name}`}
					referrerPolicy="no-referrer"
					onError={() => setBrokenSrc(thumb.src ?? null)}
					className="size-full object-contain"
				/>
			) : (
				<ImageIcon size={16} aria-hidden />
			)}
		</span>
	);
}

/** The icon of a chip: a spinner while it is read, an alert when that failed, a question when there is none. */
function iconOf(target: SourceTarget): ReactNode {
	// The state is named: the chip is a disabled link to a screen reader.
	if (target.state === "pending") {
		return (
			<span role="img" aria-label="Reading" className="flex">
				<SpinnerIcon size={12} />
			</span>
		);
	}
	if (target.state === "failed") {
		return <AlertIcon size={12} aria-label="Couldn't be read" />;
	}
	if (target.state === "missing") {
		return <QuestionIcon size={12} aria-label="Not found" />;
	}
	switch (target.kind) {
		case "file":
			return target.search || target.github ? (
				target.github ? (
					<LinkExternalIcon size={12} aria-hidden />
				) : isTest(target.search?.path ?? "") ? (
					<BeakerIcon size={12} aria-hidden />
				) : (
					<FileIcon size={12} aria-hidden />
				)
			) : null;
		case "artifact":
			return target.thumb ? (
				<ImageIcon size={12} aria-hidden />
			) : (
				<PaperclipIcon size={12} aria-hidden />
			);
		case "check":
			return target.status === "passing" ? (
				<CheckIcon size={12} aria-hidden />
			) : target.status === "failing" ? (
				<XIcon size={12} aria-hidden />
			) : (
				<DotFillIcon size={12} aria-hidden />
			);
		case "quote":
			return <QuoteIcon size={12} aria-hidden />;
		case "comment":
			return <CommentIcon size={12} aria-hidden />;
		case "link":
			return <LinkExternalIcon size={12} aria-hidden />;
	}
}

/**
 * One source of an evidence item, as a chip (CAR-604, call 5): a file
 * opens its lines in Files changed (or, when the PR doesn't change it, on
 * GitHub), an artifact its file there (a thumbnail for an image), a check
 * its CI page, a quote expands, a comment opens its thread on Details and
 * a link opens in a new tab. What the source says (a quote, a name, a
 * path, an address) is drawn as text and reaches a URL only through the
 * router's encoding, an encoded path or `safeHref`.
 *
 * Pending, failed and missing are three states with one element: a chip
 * keeps its place and its focus when the answer lands, and a thumbnail's
 * slot is there from the first render.
 */
export function SourceChip(props: {
	source: Source;
	at: SourceAt;
	facts: SourceFacts;
}): ReactNode {
	const target = sourceTarget(props.source, props.at, props.facts);
	const nav = useCodeLinkRouter();
	const [open, setOpen] = useState(false);
	const quote = useId();
	const label =
		target.kind === "link" ? (
			// Short already (linkLabel): on a second line where there is no room,
			// the end of it first, never cut.
			<span className="min-w-0 [overflow-wrap:anywhere]">
				{target.lead}
				<wbr />
				{target.tail}
			</span>
		) : (
			// One box with no gap: the end (a file's lines) sits against the cut name.
			<span className="flex min-w-0 max-w-full">
				<span className="min-w-0 truncate [overflow-wrap:anywhere]">
					{target.lead}
				</span>
				{target.tail && <span className="shrink-0">{target.tail}</span>}
			</span>
		);
	const tone =
		target.state === "failed"
			? TONE.failed
			: target.kind === "check" && target.state === "ready" && target.status
				? TONE[target.status]
				: TONE.none;
	const thumb = "thumb" in target ? target.thumb : null;

	if (target.kind === "quote") {
		return (
			<>
				<Tooltip content={target.tip} describe={false} lazy>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-expanded={open}
							aria-controls={quote}
							data-source="quote"
							data-state="ready"
							onClick={() => setOpen((o) => !o)}
							className={`${CHIP} ${LINKED} ${TONE.none}`}
						>
							{iconOf(target)}
							{label}
						</button>
					)}
				</Tooltip>
				{open && (
					<blockquote
						id={quote}
						className="w-full min-w-0 border-l-2 border-line-strong pl-3 text-sm whitespace-pre-wrap text-ink-soft [overflow-wrap:anywhere]"
					>
						{target.text}
					</blockquote>
				)}
			</>
		);
	}

	// Where a ready chip goes: the router's own (encoded) address, or an
	// external one that was checked (safeHref, an encoded GitHub path).
	let href: string | undefined;
	let external = false;
	let go: (() => void) | undefined;
	if (target.state === "ready") {
		const files = (search: FilesSearch) => {
			const to = nav.href(search);
			if (to) {
				href = to;
				go = () => nav.go(search);
			}
		};
		if (target.kind === "file") {
			if (target.search) files(target.search);
			else if (target.github) {
				href = target.github;
				external = true;
			}
		} else if (target.kind === "artifact") {
			if (target.search) files(target.search);
		} else if (target.kind === "check" || target.kind === "link") {
			if (target.href) {
				href = target.href;
				external = true;
			}
		} else if (target.kind === "comment") {
			const { router, id } = nav;
			if (router && id) {
				const where = {
					to: "/r/$id/details",
					params: { id },
					search: target.thread ? { thread: target.thread } : {},
				} as never;
				href = router.buildLocation(where).href;
				go = () => void router.navigate(where);
			}
		}
	}
	return (
		<Tooltip content={target.tip} describe={false} lazy>
			{(trigger) => (
				<a
					{...trigger}
					{...(href
						? {
								href,
								...(external
									? { target: "_blank", rel: "noreferrer noopener" }
									: {
											onClick: (e: MouseEvent) => {
												if (!plainClick(e)) return;
												e.preventDefault();
												go?.();
											},
										}),
							}
						: // No place to go (yet): still a link to the keyboard, so the
							// focus stays when the answer makes it one.
							{ role: "link", "aria-disabled": true, tabIndex: 0 })}
					{...(target.state === "pending" ? { "aria-busy": true } : {})}
					{...(target.kind === "file"
						? { "aria-label": `${target.label}${STATE_NAME[target.state]}` }
						: {})}
					data-source={target.kind}
					data-state={target.state}
					{...(target.kind === "check" && target.status
						? { "data-status": target.status }
						: {})}
					className={`${CHIP} ${href ? LINKED : ""} ${tone} ${thumb ? "flex-col items-start gap-1 py-1.5" : ""}`}
				>
					{thumb && <ThumbSlot thumb={thumb} name={target.label} />}
					<span className="flex max-w-full min-w-0 items-center gap-1.5">
						{iconOf(target)}
						{label}
					</span>
				</a>
			)}
		</Tooltip>
	);
}
