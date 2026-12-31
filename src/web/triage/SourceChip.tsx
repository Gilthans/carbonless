import {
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
import { Tooltip } from "../Tooltip";
import { type SourceAt, type SourceFacts, sourceTarget } from "./sourceTarget";

const CHIP =
	"inline-flex min-h-10 max-w-full min-w-0 items-center gap-1.5 rounded-md border bg-canvas px-2.5 text-xs focus-visible:outline-2 focus-visible:outline-accent";
const LINKED = "hover:bg-overlay hover:text-ink";
const TONE = {
	passing: "border-ok/40 text-ok",
	failing: "border-bad/40 text-bad",
	pending: "border-warn/40 text-warn",
	none: "border-line text-ink-soft",
} as const;
const IMAGE =
	"block max-h-24 max-w-full rounded-sm border border-line object-contain";

/** Shown for a name: the test files get the flask, as in the mockups. */
const isTest = (path: string) =>
	/(^|[/._-])(tests?|spec|e2e)([/._-]|$)/i.test(path);

const plainClick = (e: MouseEvent) =>
	e.button === 0 && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);

/**
 * One source of an evidence item, as a chip (CAR-604, call 5): a file
 * opens its lines in Files changed, an artifact its file there (a
 * thumbnail for an image), a check its CI page, a quote expands, a comment
 * opens its thread on Details and a link opens in a new tab. What the
 * source says (a quote, a name, a path, an address) is drawn as text and
 * reaches a URL only through the router's encoding or `safeHref`.
 */
export function SourceChip(props: {
	source: Source;
	at: SourceAt;
	facts: SourceFacts;
}): ReactNode {
	const target = sourceTarget(props.source, props.at, props.facts);
	const nav = useCodeLinkRouter();
	const [broken, setBroken] = useState(false);
	const [open, setOpen] = useState(false);
	const quote = useId();
	const label = (
		<span className="min-w-0 truncate [overflow-wrap:anywhere]">
			{target.label}
		</span>
	);
	const withTip = (
		child: (
			trigger: Parameters<Parameters<typeof Tooltip>[0]["children"]>[0],
		) => ReactNode,
	) => (
		<Tooltip content={target.tip} describe={false} lazy>
			{child}
		</Tooltip>
	);
	const thumb = (src: string | undefined, name: string) =>
		src && !broken ? (
			<img
				src={src}
				alt={`Preview of ${name}`}
				referrerPolicy="no-referrer"
				onError={() => setBroken(true)}
				className={IMAGE}
			/>
		) : null;
	/** A chip that is a link: `href` and what a plain click does. */
	const link = (
		href: string,
		go: () => void,
		icon: ReactNode,
		image: ReactNode,
		tone: string = TONE.none,
		external = false,
	) =>
		withTip((trigger) => (
			<a
				{...trigger}
				href={href}
				{...(external
					? { target: "_blank", rel: "noreferrer noopener" }
					: {
							onClick: (e: MouseEvent) => {
								if (!plainClick(e)) return;
								e.preventDefault();
								go();
							},
						})}
				data-source={target.kind}
				className={`${CHIP} ${LINKED} ${tone} ${image ? "flex-col items-start gap-1 py-1.5" : ""}`}
			>
				{image}
				<span className="flex min-w-0 max-w-full items-center gap-1.5">
					{icon}
					{label}
				</span>
			</a>
		));
	/** A chip that opens nothing: it only says what the source is. */
	const still = (icon: ReactNode, tone: string = TONE.none) =>
		withTip((trigger) => (
			<span
				{...trigger}
				data-source={target.kind}
				// Focusable so the keyboard and a tap can read the tooltip.
				// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
				tabIndex={0}
				className={`${CHIP} ${tone}`}
			>
				{icon}
				{label}
			</span>
		));
	const icon = (Icon: typeof FileIcon) => <Icon size={12} aria-hidden />;
	const goFiles = (search: FilesSearch) => () => nav.go(search);
	const filesHref = (search: FilesSearch) => nav.href(search);

	switch (target.kind) {
		case "file": {
			const href = filesHref(target.search);
			const mark = icon(
				isTest(target.search.path ?? "") ? BeakerIcon : FileIcon,
			);
			return href
				? link(href, goFiles(target.search), mark, null)
				: still(mark);
		}
		case "artifact": {
			const href = filesHref(target.search);
			const mark = icon(target.image ? ImageIcon : PaperclipIcon);
			const image = thumb(target.image, target.label);
			return href
				? link(href, goFiles(target.search), mark, image)
				: still(mark);
		}
		case "check": {
			const mark =
				target.status === "passing"
					? icon(CheckIcon)
					: target.status === "failing"
						? icon(XIcon)
						: target.status === "pending"
							? icon(DotFillIcon)
							: icon(QuestionIcon);
			const tone = target.status ? TONE[target.status] : TONE.none;
			return target.href
				? link(target.href, () => {}, mark, null, tone, true)
				: still(mark, tone);
		}
		case "quote":
			return (
				<>
					{withTip((trigger) => (
						<button
							type="button"
							{...trigger}
							aria-expanded={open}
							aria-controls={quote}
							data-source="quote"
							onClick={() => setOpen((o) => !o)}
							className={`${CHIP} ${LINKED} ${TONE.none}`}
						>
							{icon(QuoteIcon)}
							{label}
						</button>
					))}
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
		case "comment": {
			const mark = icon(CommentIcon);
			const search = target.thread ? { thread: target.thread } : {};
			const { router, id } = nav;
			if (!router || !id) return still(mark);
			const where = {
				to: "/r/$id/details",
				params: { id },
				search,
			} as never;
			return link(
				router.buildLocation(where).href,
				() => void router.navigate(where),
				mark,
				null,
			);
		}
		case "link": {
			const mark = icon(LinkExternalIcon);
			if (!target.href) return still(mark);
			return link(
				target.href,
				() => {},
				mark,
				thumb(target.image, target.label),
				TONE.none,
				true,
			);
		}
	}
}
