import { LinkExternalIcon } from "@primer/octicons-react";
import type { MouseEvent, ReactNode } from "react";
import { type CodeAddress, lineRange, samePr } from "../../shared/codeRef";
import { INVISIBLE } from "../code/invisibleChars";
import type { FilesSearch } from "../files/landing";
import { Tooltip, TooltipPath } from "../Tooltip";
import type { CodeRef } from "./codeLinks";
import { BAD_CODE_LINK } from "./linkMarks";
import { useCodeLinkRouter } from "./useCodeLinkRouter";

/**
 * A link to code in the agent's text (CAR-267): built by crb from the
 * checked parts of its address, never from the address itself. Code of
 * this PR opens here, in the comparison the agent read; any other PR's in
 * a new tab, which the icon says. The words are the agent's, so the
 * tooltip always names the real target. Drawing one asks for nothing:
 * only a click does.
 */

/** A link's words as drawn, and the text of the last of them. */
export interface LinkLabel {
	nodes: ReactNode[];
	last: string;
}

/** In a line of text, with a 40px tap area for a finger (over the lines around it, moving none). */
const LINK =
	"rounded-sm text-link hover:underline focus-visible:outline-2 focus-visible:outline-accent any-pointer-coarse:py-[13px]";

/** Characters of a last word kept on one line with the icon. */
const WORD = 24;

const icon = (
	<LinkExternalIcon
		size={12}
		aria-hidden
		className="ml-0.5 inline-block align-[-1px]"
	/>
);

/** The label, its last word and the new-tab icon on one line. */
function withIcon({ nodes, last }: LinkLabel): ReactNode {
	const end = nodes.at(-1);
	const before = nodes.slice(0, -1);
	const kept = (content: ReactNode) => (
		<span className="whitespace-nowrap">
			{content}
			{icon}
		</span>
	);
	if (typeof end !== "string") {
		return (
			<>
				{before}
				{last.length <= WORD && !/\s/.test(last)
					? kept(end)
					: [end, kept(null)]}
			</>
		);
	}
	const text = end.trimEnd();
	const word = /\S*$/.exec(text)?.[0] ?? "";
	// A word too long for a phone's line may break, all but its end.
	const from =
		text.length - (word.length <= WORD ? word.length : Math.min(4, WORD));
	return (
		<>
			{before}
			{text.slice(0, from)}
			{kept(text.slice(from))}
		</>
	);
}

/** Untrusted text in a tooltip: what wouldn't show (a bidi control) as its code point. */
const visible = (text: string): string =>
	[...text]
		.map((ch) =>
			ch !== " " && INVISIBLE.test(ch)
				? `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`
				: ch,
		)
		.join("");

const short = (oid: string) => oid.slice(0, 7);

/** Where a link goes, for its tooltip. */
function Target(props: { address: CodeAddress; elsewhere: boolean }) {
	const { address: a, elsewhere } = props;
	return (
		<>
			{elsewhere && (
				<span className="block font-semibold">
					{`${a.owner}/${a.repo}#${a.number}`}
				</span>
			)}
			<TooltipPath>{`${visible(a.path)}:${lineRange(a)}`}</TooltipPath>
			<span className="block text-muted">
				{a.side === "LEFT" ? "removed, " : ""}
				{`at ${short(a.commit)}`}
				{a.from ? `, since ${short(a.from)}` : ""}
			</span>
			{elsewhere && <span className="block">Opens in a new tab</span>}
		</>
	);
}

/** A file link's target in this PR, for its tooltip. */
export function FileTarget(props: { refTo: CodeRef }) {
	const { path, start = 1, end = start } = props.refTo;
	return (
		<TooltipPath>{`${visible(path)}:${lineRange({ start, end })}`}</TooltipPath>
	);
}

/** Follows a link here on a plain click; any other (a new tab) is the browser's. */
const follow = (go: () => void) => (e: MouseEvent<HTMLAnchorElement>) => {
	if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
		return;
	e.preventDefault();
	go();
};

/** A `crb:code/…` link. */
export function CodeLink(props: {
	address: CodeAddress;
	label: LinkLabel;
	/** It was followed here (a card may give way). */
	onFollow?: () => void;
}) {
	const { address, label } = props;
	const links = useCodeLinkRouter();
	// Which PR this is says where it opens: its text until that is known.
	if (!links.id || !links.pr) return <>{label.nodes}</>;
	const elsewhere = !samePr(address, links.pr);
	const search = links.searchOf(address);
	return (
		<Tooltip content={<Target address={address} elsewhere={elsewhere} />}>
			{(trigger) =>
				elsewhere ? (
					<a
						{...trigger}
						href={links.tabHref(address)}
						target="_blank"
						rel="noopener"
						data-testid="agent-code-link"
						data-opens="tab"
						className={LINK}
					>
						{withIcon(label)}
					</a>
				) : (
					<a
						{...trigger}
						href={links.href(search)}
						onClick={follow(() => {
							links.go(search);
							props.onFollow?.();
						})}
						data-testid="agent-code-link"
						data-opens="here"
						className={LINK}
					>
						{label.nodes}
					</a>
				)
			}
		</Tooltip>
	);
}

/** A Markdown link to `path:line` of this PR's files, `search` its target. */
export function FileLink(props: {
	refTo: CodeRef;
	search: FilesSearch;
	label: LinkLabel;
}) {
	const links = useCodeLinkRouter();
	return (
		<Tooltip content={<FileTarget refTo={props.refTo} />}>
			{(trigger) => (
				<a
					{...trigger}
					href={links.href(props.search)}
					onClick={follow(() => links.go(props.search))}
					data-testid="agent-code-link"
					data-opens="here"
					className={LINK}
				>
					{props.label.nodes}
				</a>
			)}
		</Tooltip>
	);
}

/** A code link whose address isn't one: its words, muted, never a link. */
export function BadCodeLink(props: { label: LinkLabel }) {
	return (
		<Tooltip content={BAD_CODE_LINK}>
			{(trigger) => (
				<span
					{...trigger}
					data-testid="agent-code-link-bad"
					// Focusable so keyboard and touch users get the tip.
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip opens on focus.
					tabIndex={0}
					className="rounded-sm text-muted underline decoration-dotted underline-offset-[3px] focus-visible:outline-2 focus-visible:outline-accent any-pointer-coarse:py-[13px]"
				>
					{props.label.nodes}
				</span>
			)}
		</Tooltip>
	);
}
