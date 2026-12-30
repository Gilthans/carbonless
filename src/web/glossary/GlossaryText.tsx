import { FileIcon } from "@primer/octicons-react";
import { type MouseEvent, type ReactNode, useMemo } from "react";
import type { CodeAddress } from "../../shared/codeRef";
import { type GlossaryIndex, matchText } from "../../shared/glossary";
import {
	BadCodeLink,
	CodeLink,
	FileTarget,
	type LinkLabel,
} from "../agent/CodeLink";
import { type CodeRef, codeLinkSearch } from "../agent/codeLinks";
import { useCodeLinkRouter } from "../agent/useCodeLinkRouter";
import { Tooltip, type TooltipTriggerProps } from "../Tooltip";
import {
	CODE_ADDRESS,
	definitionDom,
	definitionLine,
	FILE_REF,
	refText,
} from "./definition";

/** A commit id: the only `commit` a file link carries. */
const OID = /^[0-9a-f]{40}$/;

/**
 * A definition as the card and the panel show it (CAR-335, Markdown since
 * CAR-357): definitionDom's sanitized Markdown, drawn as React elements
 * from a fixed set of tags (anything else gives its text), with
 *
 * - code links (CAR-267): `crb:code/…`, code in any PR at a commit
 *   (CodeLink: here, or another PR in a new tab);
 * - file links: a path of the PR's files opens it in Files changed, in the
 *   comparison the reviewer is on (no head: codeLinkSearch's current
 *   view); the href is the router's, built from the checked ref;
 * - entry links: other entries' terms in the rendered text (never in code,
 *   a link or a file link; an entry never links to itself) move the card
 *   or pane to that entry (`onLink`).
 */
export function GlossaryText(props: {
	text: string;
	/** The glossary's index; no entry links without it. */
	index?: GlossaryIndex;
	/** The entry this is the definition of: never a link. */
	self?: string;
	onLink: (entry: string) => void;
	/** A file link was followed (the card or panel may give way). */
	onFile?: () => void;
	/**
	 * The commit the text's line numbers count on, when it is not the one
	 * shown: a file link to a line opens as moved, as a thread's does.
	 */
	commit?: string;
}) {
	const { text, index, self, onLink, onFile, commit } = props;
	const links = useCodeLinkRouter();
	const paths = links.id ? links.files : undefined;
	const dom = useMemo(() => definitionDom(text, paths), [text, paths]);
	const file = (
		ref: CodeRef,
		children: ReactNode,
		key: string,
		words: string,
	): ReactNode => {
		let search = codeLinkSearch(ref, undefined, links.files, links.patchsets);
		if (search?.line !== undefined) {
			// Only a commit id: anything else is ignored.
			if (commit && OID.test(commit)) {
				search = { ...search, moved: true, commit };
			}
		}
		const href = search ? links.href(search) : "";
		if (!search || !href) return children;
		const click = (e: MouseEvent<HTMLAnchorElement>) => {
			if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
				return;
			e.preventDefault();
			links.go(search);
			onFile?.();
		};
		const link = (trigger?: TooltipTriggerProps) => (
			<a
				key={key}
				{...trigger}
				href={href}
				onClick={click}
				data-testid="glossary-file-link"
				className="rounded-sm text-link underline decoration-link/40 underline-offset-[3px] hover:decoration-link focus-visible:outline-2 focus-visible:outline-accent"
			>
				<FileIcon
					size={12}
					aria-hidden
					className="mr-0.5 inline-block align-[-1px]"
				/>
				{children}
			</a>
		);
		// Words of its own (a Markdown link's) could name another place: the
		// tooltip says the real one.
		return ref.start === undefined || words === refText(ref) ? (
			link()
		) : (
			<Tooltip key={key} content={<FileTarget refTo={ref} />}>
				{link}
			</Tooltip>
		);
	};
	const code = (address: CodeAddress | null, label: LinkLabel, key: string) =>
		address ? (
			<CodeLink key={key} address={address} label={label} onFollow={onFile} />
		) : (
			<BadCodeLink key={key} label={label} />
		);
	const ctx: Ctx = {
		index,
		self,
		onLink,
		file,
		code,
		plain: false,
		inLink: false,
	};
	return (
		<div className="min-w-0 [overflow-wrap:anywhere] [&>*+*]:mt-1.5">
			{children(dom, ctx, "r")}
		</div>
	);
}

/** A list row's text: the first line, its Markdown marks gone (definitionLine). */
export function GlossaryLine(props: { text: string }) {
	const line = useMemo(() => definitionLine(props.text), [props.text]);
	return <span data-one-line>{line}</span>;
}

interface Ctx {
	index?: GlossaryIndex;
	self?: string;
	onLink: (entry: string) => void;
	/** `words`: the link's text. */
	file: (
		ref: CodeRef,
		children: ReactNode,
		key: string,
		words: string,
	) => ReactNode;
	/** A code link by its checked address; null for one crb can't open. */
	code: (
		address: CodeAddress | null,
		label: LinkLabel,
		key: string,
	) => ReactNode;
	/** Inside code, a link or a file link: no entry links. */
	plain: boolean;
	/** Inside a file link: its code takes the link's color. */
	inLink: boolean;
}

const CODE =
	"rounded bg-overlay px-1 font-mono text-[0.92em] [overflow-wrap:anywhere]";

/** Classes per tag kept (the card's size: compact, design tokens only). */
const TAGS: Record<string, string> = {
	p: "",
	strong: "font-semibold text-ink",
	b: "font-semibold text-ink",
	em: "italic text-ink",
	i: "italic text-ink",
	del: "line-through",
	s: "line-through",
	strike: "line-through",
	ins: "underline",
	sub: "",
	sup: "",
	kbd: "rounded border border-line-strong px-1 font-mono text-[0.92em]",
	ul: "list-disc space-y-0.5 pl-5",
	ol: "list-decimal space-y-0.5 pl-5",
	li: "[&>ol]:mt-0.5 [&>ul]:mt-0.5",
	blockquote: "border-l-2 border-line-strong pl-2 text-muted",
	pre: "overflow-x-auto rounded-md bg-code p-2 font-mono text-xs leading-5 text-code-ink [scrollbar-width:thin]",
	table: "block max-w-full overflow-x-auto border-collapse text-xs",
	thead: "",
	tbody: "",
	tr: "",
	th: "border border-line px-1.5 py-0.5 text-left font-semibold text-ink",
	td: "border border-line px-1.5 py-0.5",
};

const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * An external link's href, checked again here (the sanitizer already
 * kept only these): absolute, and http(s) or mailto. Anything else (a
 * relative or protocol-relative href, another scheme) gives no link.
 */
function safeHref(href: string | null): string | null {
	if (!href) return null;
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return null;
	}
	return LINK_PROTOCOLS.has(url.protocol) ? url.href : null;
}

function children(el: Node, ctx: Ctx, key: string): ReactNode[] {
	return [...el.childNodes].map((n, i) => node(n, ctx, `${key}.${i}`));
}

function node(n: Node, ctx: Ctx, key: string): ReactNode {
	if (n.nodeType === Node.TEXT_NODE) return textOf((n as Text).data, ctx, key);
	if (n.nodeType !== Node.ELEMENT_NODE) return null;
	const el = n as Element;
	const tag = el.localName;
	if (tag === "br") return <br key={key} />;
	if (tag === "hr") return <hr key={key} className="border-line" />;
	if (tag === "svg" || tag === "img") return null;
	if (tag === "input") {
		if (el.getAttribute("type") !== "checkbox") return null;
		return (
			<input
				key={key}
				type="checkbox"
				disabled
				checked={el.hasAttribute("checked")}
				readOnly
				className="mr-1 align-middle"
			/>
		);
	}
	if (tag === "a") {
		const address = el.getAttribute(CODE_ADDRESS);
		if (address !== null) {
			const nodes = children(
				el,
				{ ...ctx, plain: true, inLink: address !== "" },
				key,
			);
			const label = { nodes, last: el.lastChild?.textContent ?? "" };
			return ctx.code(
				address ? (JSON.parse(address) as CodeAddress) : null,
				label,
				key,
			);
		}
		const raw = el.getAttribute(FILE_REF);
		if (raw !== null) {
			let ref: CodeRef | undefined;
			try {
				ref = JSON.parse(raw) as CodeRef;
			} catch {
				ref = undefined;
			}
			const inner = children(el, { ...ctx, plain: true, inLink: true }, key);
			return ref ? ctx.file(ref, inner, key, el.textContent ?? "") : inner;
		}
		const href = safeHref(el.getAttribute("href"));
		const inner = children(el, { ...ctx, plain: true }, key);
		if (!href) return inner;
		return (
			<a
				key={key}
				href={href}
				target="_blank"
				rel="noopener noreferrer"
				className="text-link underline decoration-link/40 underline-offset-[3px] hover:decoration-link focus-visible:outline-2 focus-visible:outline-accent"
			>
				{inner}
			</a>
		);
	}
	if (tag === "code") {
		const inPre = el.parentElement?.localName === "pre";
		return (
			<code
				key={key}
				className={
					inPre
						? "font-mono"
						: `${CODE} ${ctx.inLink ? "text-link" : "text-ink-soft"}`
				}
			>
				{children(el, { ...ctx, plain: true }, key)}
			</code>
		);
	}
	const cls = TAGS[tag];
	if (cls === undefined) return children(el, ctx, key);
	const plain = ctx.plain || tag === "pre" || tag === "kbd";
	const kids = children(el, { ...ctx, plain }, key);
	const props: Record<string, unknown> = { key, className: cls || undefined };
	if (tag === "ul" && el.classList.contains("contains-task-list"))
		props.className = "space-y-0.5";
	if (tag === "ol") {
		const start = Number(el.getAttribute("start"));
		if (Number.isInteger(start) && start > 0) props.start = start;
	}
	if (tag === "th" || tag === "td") {
		for (const a of ["colspan", "rowspan"] as const) {
			const v = Number(el.getAttribute(a));
			if (Number.isInteger(v) && v > 1)
				props[a === "colspan" ? "colSpan" : "rowSpan"] = v;
		}
	}
	return createTag(tag, props, kids);
}

function createTag(
	tag: string,
	props: Record<string, unknown>,
	kids: ReactNode[],
): ReactNode {
	const Tag = tag as "p";
	return <Tag {...(props as object)}>{kids}</Tag>;
}

/** A text node's text, other entries' terms as links (outside code and links). */
function textOf(text: string, ctx: Ctx, key: string): ReactNode {
	if (ctx.plain || !ctx.index) return text;
	const matches = matchText(ctx.index, text, { exclude: ctx.self });
	if (!matches.length) return text;
	const out: ReactNode[] = [];
	let at = 0;
	for (const m of matches) {
		if (m.from > at) out.push(text.slice(at, m.from));
		out.push(
			<button
				key={`${key}:${m.from}`}
				type="button"
				data-glossary-link={m.entry}
				onClick={() => ctx.onLink(m.entry)}
				className="inline cursor-pointer text-left text-link underline decoration-link/40 underline-offset-[3px] hover:decoration-link focus-visible:outline-2 focus-visible:outline-accent"
			>
				{text.slice(m.from, m.to)}
			</button>,
		);
		at = m.to;
	}
	if (at < text.length) out.push(text.slice(at));
	return out;
}
