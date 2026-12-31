/**
 * An agent's reply: GitHub-flavored Markdown, rendered like a GitHub
 * comment. The prose goes through `marked` and then sanitizeGithubHtml
 * (GithubHtml), the same allowlist as GitHub's own HTML, so raw HTML,
 * handlers, `javascript:` links and non-https images in a reply are
 * stripped. Fenced code in a language the diff highlights is drawn as the
 * diff's code rows; a `diff` fence as added and deleted rows. `path:line`
 * refs to files of the PR become router links to Files changed at the
 * answer's `head` (codeLinks.ts), and `crb:c/<id>` citations of this
 * review's agent conversations links that open them (conversationLinks.ts).
 */
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { Marked, type Token, type Tokens, type TokensList } from "marked";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { forGithub } from "../../shared/codeRef";
import { commentForGithub } from "../../shared/codeRefLinks";
import type { HunkLine } from "../../shared/diffHunk";
import { reviewQuery, sessionQuery } from "../api";
import { languageFor } from "../files/highlight";
import { type FilesSearch, parseFilesSearch } from "../files/landing";
import { GithubHtml } from "../GithubHtml";
import { CodeRows } from "../threads/CommentBody";
import { AgentComment, type CommentAt } from "./AgentComment";
import { agentThreadsQuery } from "./api";
import { Citation } from "./Citation";
import { CodeLinkMount } from "./CodeLinkMount";
import { codeLinkSearch, linkCodeRefs } from "./codeLinks";
import { linkCitations } from "./conversationLinks";
import { LinkMarks, type NamedCode, namedCode, namedWords } from "./linkMarks";
import { useCodeLinkRouter } from "./useCodeLinkRouter";

/** The marked links of the render under way; parsing is synchronous. */
let marking: LinkMarks<NamedCode> | null = null;

const md = new Marked({
	gfm: true,
	breaks: false,
	async: false,
	renderer: {
		// A link that names code (CAR-267): a marker address, which
		// useCodeLinkMounts turns into the link crb builds.
		link({ href, tokens }) {
			const named = marking && namedCode(href);
			if (!marking || !named) return false;
			return `<a href="${marking.href(named)}">${this.parser.parseInline(tokens)}</a>`;
		},
	},
});

type Part =
	| { kind: "html"; html: string; marks: LinkMarks<NamedCode> }
	| { kind: "code"; path: string; lines: HunkLine[] }
	/** A ```comment block (CAR-83): its raw text, and its index in the message. */
	| { kind: "comment"; block: number; text: string };

/** A fence's lines as rows: a `diff` fence by its signs, others as context. */
function fenceLines(text: string, diff: boolean): HunkLine[] {
	return text.split("\n").map((line) => {
		if (diff && line.startsWith("+") && !line.startsWith("+++")) {
			return { kind: "add", oldNo: null, newNo: null, text: line.slice(1) };
		}
		if (diff && line.startsWith("-") && !line.startsWith("---")) {
			return { kind: "del", oldNo: null, newNo: null, text: line.slice(1) };
		}
		return {
			kind: "context",
			oldNo: null,
			newNo: null,
			text: diff && line.startsWith(" ") ? line.slice(1) : line,
		};
	});
}

/**
 * The reply as prose, code and comment parts, in order. A comment part is
 * a top-level fence whose info string is exactly `comment`; one nested in
 * a list or a quote stays code. Blocks are numbered in order from 0.
 */
export function agentParts(text: string): Part[] {
	const tokens = md.lexer(text);
	const parts: Part[] = [];
	let prose: Token[] = [];
	let blocks = 0;
	const flush = () => {
		if (!prose.length) return;
		const list = Object.assign(prose, { links: tokens.links }) as TokensList;
		const marks = new LinkMarks<NamedCode>();
		marking = marks;
		try {
			parts.push({ kind: "html", html: md.parser(list), marks });
		} finally {
			marking = null;
		}
		prose = [];
	};
	for (const token of tokens) {
		if (token.type === "code") {
			const code = token as Tokens.Code;
			if (!code.codeBlockStyle && (code.lang ?? "").trim() === "comment") {
				flush();
				// GitHub knows no `crb:` address: its own links, before the
				// reviewer reads the text or posts it (CAR-267).
				parts.push({
					kind: "comment",
					block: blocks++,
					text: forGithub(code.text),
				});
				continue;
			}
			const info = (code.lang ?? "").trim().split(/\s+/)[0]?.toLowerCase();
			const diff = info === "diff" || info === "patch";
			// The info string names a language, not a path: `x.<info>`.
			const path = info ? `x.${info}` : "";
			if (!code.codeBlockStyle && (diff || (info && languageFor(path)))) {
				flush();
				parts.push({ kind: "code", path, lines: fenceLines(code.text, diff) });
				continue;
			}
		}
		prose.push(token);
	}
	flush();
	return parts;
}

const LINK_CLASS =
	"rounded-sm text-link hover:underline focus-visible:outline-2 focus-visible:outline-accent";

/**
 * Turns the code refs in the rendered prose into router links: the hrefs
 * are the router's own for a FilesSearch built from the matched path and
 * numbers, and a plain click navigates through the router.
 */
function useCodeLinks(
	root: React.RefObject<HTMLDivElement | null>,
	text: string,
	head: string | undefined,
) {
	const { router, id, files, patchsets, href, go } = useCodeLinkRouter();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `text` is what re-renders the prose.
	useLayoutEffect(() => {
		const el = root.current;
		if (!el || !router || !id || files.size === 0) return;
		for (const prose of el.querySelectorAll<HTMLElement>(".markdown-body")) {
			linkCodeRefs(prose, (ref) => {
				const search = codeLinkSearch(ref, head, files, patchsets);
				if (!search) return null;
				const link = el.ownerDocument.createElement("a");
				link.dataset.testid = "agent-code-link";
				link.className = LINK_CLASS;
				link.href = href(search);
				// The target travels on the link itself, so a run that re-renders
				// (new files, patch sets) never leaves a link the click can't read.
				link.dataset.search = JSON.stringify(search);
				return link;
			});
		}
		const onClick = (e: MouseEvent) => {
			const link = (e.target as Element | null)?.closest<HTMLElement>("a");
			// Those made above; a CodeLink follows itself.
			if (!link?.dataset.search) return;
			if (e.button !== 0) return;
			if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
			e.preventDefault();
			let raw: unknown;
			try {
				raw = JSON.parse(link.dataset.search ?? "");
			} catch {
				return;
			}
			const search: FilesSearch = parseFilesSearch(
				raw as Record<string, unknown>,
			);
			go(search);
		};
		el.addEventListener("click", onClick);
		return () => el.removeEventListener("click", onClick);
	}, [root, router, id, files, patchsets, head, href, go, text]);
}

/** One link to code: what it names, and the sanitized link it was, for its words. */
interface CodeLinkAt {
	named: NamedCode;
	words: Element;
}

/**
 * The Markdown links that name code (CAR-267), each marked by the
 * renderer: the sanitized link makes way for an empty
 * `span[data-code-link]`, before anything is painted, where AgentMarkdown
 * mounts a CodeLinkMount (a portal). Runs again when the text changes;
 * spans already made are kept.
 */
function useCodeLinkMounts(
	root: React.RefObject<HTMLDivElement | null>,
	parts: readonly Part[],
): { span: HTMLElement; at: CodeLinkAt }[] {
	const made = useRef(new WeakMap<Element, CodeLinkAt>());
	const [mounts, setMounts] = useState<{ span: HTMLElement; at: CodeLinkAt }[]>(
		[],
	);
	useLayoutEffect(() => {
		const el = root.current;
		if (!el) return;
		const marks = parts.flatMap((p) => (p.kind === "html" ? [p.marks] : []));
		el.querySelectorAll<HTMLElement>(".markdown-body[data-prose]").forEach(
			(prose, i) => {
				const own = marks[i];
				if (!own) return;
				for (const a of prose.querySelectorAll("a[href]")) {
					const named = own.read(a);
					if (named === undefined) continue;
					if (named === null) {
						a.replaceWith(...a.childNodes);
						continue;
					}
					const span = el.ownerDocument.createElement("span");
					span.dataset.codeLink = "";
					a.replaceWith(span);
					made.current.set(span, { named, words: a });
				}
				own.scrub(prose, namedWords);
			},
		);
		const found = [
			...el.querySelectorAll<HTMLElement>("span[data-code-link]"),
		].flatMap((span) => {
			const at = made.current.get(span);
			return at ? [{ span, at }] : [];
		});
		setMounts((was) =>
			was.length === found.length &&
			was.every((m, i) => m.span === found[i]?.span)
				? was
				: found,
		);
	}, [root, parts]);
	return mounts;
}

/**
 * The agent's citations (`crb:c/<id>`) in the rendered prose, for ids among
 * this review's agent threads (anything else stays text): each token makes
 * way for an empty `span[data-cite]`, where AgentMarkdown mounts a
 * Citation (a portal), which labels and links it as what the page knows
 * changes. Runs again when the text or the threads change; spans already
 * made are kept.
 */
function useCitationMounts(
	root: React.RefObject<HTMLDivElement | null>,
	text: string,
): HTMLElement[] {
	const router = useRouter({ warn: false });
	const threads = useQuery({ ...agentThreadsQuery, enabled: false }).data
		?.threads;
	const [mounts, setMounts] = useState<HTMLElement[]>([]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `text` is what re-renders the prose.
	useLayoutEffect(() => {
		const el = root.current;
		if (!el || !router || !threads?.length) return;
		const known = new Set(threads.map((t) => t.id));
		const doc = el.ownerDocument;
		for (const prose of el.querySelectorAll<HTMLElement>(".markdown-body")) {
			linkCitations(prose, (id) => {
				if (!known.has(id)) return null;
				const span = doc.createElement("span");
				span.dataset.cite = id;
				return span;
			});
		}
		const found = [...el.querySelectorAll<HTMLElement>("span[data-cite]")];
		setMounts((was) =>
			was.length === found.length && was.every((m, i) => m === found[i])
				? was
				: found,
		);
	}, [root, router, threads, text]);
	return mounts;
}

/**
 * The commit an answer talks about: its own, else the head the question it
 * answers was asked on, else the one the conversation the agent opened is on.
 */
function answerHead(at: CommentAt | undefined, head: string | undefined) {
	if (head || !at) return head;
	const { thread, message } = at;
	const asked = thread.messages.find((m) => m.id === message.replyTo);
	if (message.replyTo) return asked?.view?.right;
	return thread.anchor.subject === "review" ? undefined : thread.anchor.commit;
}

/** A ```comment block's text as GitHub gets it (commentForGithub). */
function useCommentText(at: CommentAt | undefined, head: string | undefined) {
	const pr = useQuery({ ...sessionQuery, enabled: false }).data?.pr;
	const review = useQuery({ ...reviewQuery(), enabled: false }).data;
	const commit = answerHead(at, head);
	return useMemo(() => {
		// A deleted file has no lines at the head to link to.
		const files = new Set(
			review?.files.filter((f) => f.status !== "deleted").map((f) => f.path),
		);
		const where = pr && commit ? { ...pr, commit } : null;
		return (text: string) => commentForGithub(text, where, files);
	}, [pr, review, commit]);
}

export function AgentMarkdown(props: {
	text: string;
	/** The commit the answer was written on: its code links open there. */
	head?: string;
	/**
	 * The conversation and message its ```comment blocks post from; none:
	 * they show read-only (a turn still streaming, nowhere to post).
	 */
	comment?: CommentAt;
}) {
	const parts = useMemo(() => agentParts(props.text), [props.text]);
	const toGithub = useCommentText(props.comment, props.head);
	const root = useRef<HTMLDivElement>(null);
	// First: the other links leave its mounts alone.
	const codeLinks = useCodeLinkMounts(root, parts);
	useCodeLinks(root, props.text, props.head);
	const citations = useCitationMounts(root, props.text);
	return (
		<div ref={root} className="min-w-0">
			{codeLinks.map(({ span, at }, i) =>
				createPortal(
					<CodeLinkMount named={at.named} words={at.words} head={props.head} />,
					span,
					`code:${i}`,
				),
			)}
			{citations.map((span) =>
				createPortal(
					<Citation thread={span.dataset.cite ?? ""} />,
					span,
					span.dataset.cite,
				),
			)}
			{parts.map((part, i) =>
				part.kind === "html" ? (
					// Parts keep their order while the text grows.
					// biome-ignore lint/suspicious/noArrayIndexKey: see above.
					<GithubHtml key={i} html={part.html} prose />
				) : part.kind === "comment" ? (
					<AgentComment
						// biome-ignore lint/suspicious/noArrayIndexKey: see above.
						key={i}
						text={toGithub(part.text)}
						block={part.block}
						at={props.comment}
					/>
				) : (
					<div
						// biome-ignore lint/suspicious/noArrayIndexKey: see above.
						key={i}
						className="my-2 min-w-0 overflow-x-auto rounded-md border border-line bg-code font-mono text-xs leading-5 text-code-ink [scrollbar-width:thin]"
					>
						<table className="w-full border-collapse">
							<CodeRows
								lines={part.lines}
								path={part.path}
								wrap={false}
								testId="agent-code-line"
							/>
						</table>
					</div>
				),
			)}
		</div>
	);
}
