import type { ReactNode } from "react";
import { showsText } from "../glossary/definition";
import { BadCodeLink, CodeLink, FileLink, type LinkLabel } from "./CodeLink";
import { codeLinkSearch } from "./codeLinks";
import { fileRef, type NamedCode, namedWords } from "./linkMarks";
import { useCodeLinkRouter } from "./useCodeLinkRouter";

/** The inline marks a link's words keep; anything else gives its text. */
const MARKS = new Set(["code", "strong", "b", "em", "i", "del", "s", "kbd"]);

function inline(el: Node, key = "l"): ReactNode[] {
	return [...el.childNodes].flatMap((n, i): ReactNode[] => {
		if (n.nodeType === Node.TEXT_NODE) return [(n as Text).data];
		if (n.nodeType !== Node.ELEMENT_NODE) return [];
		const tag = (n as Element).localName;
		if (tag === "svg" || tag === "img") return [];
		const inner = inline(n, `${key}.${i}`);
		if (!MARKS.has(tag)) return inner;
		const Mark = tag as "code";
		return [
			// The label never changes: its parts keep their order.
			// biome-ignore lint/suspicious/noArrayIndexKey: see above.
			<Mark key={`${key}.${i}`}>{inner}</Mark>,
		];
	});
}

/**
 * One Markdown link to code in an agent's reply, drawn where it was
 * (AgentMarkdown mounts it there): `words` is the sanitized link, for what
 * it says. A path:line that is none of the PR's files is its text, as any
 * address that leads nowhere.
 */
export function CodeLinkMount(props: {
	named: NamedCode;
	words: Element;
	/** The commit the answer was written on: a path:line opens there. */
	head: string | undefined;
}) {
	const { named, words } = props;
	const { id, files, patchsets } = useCodeLinkRouter();
	const label: LinkLabel = showsText(words)
		? { nodes: inline(words), last: words.lastChild?.textContent ?? "" }
		: { nodes: [namedWords(named)], last: namedWords(named) };
	if (named.kind === "bad") return <BadCodeLink label={label} />;
	if (named.kind === "code") {
		return <CodeLink address={named.address} label={label} />;
	}
	const ref = id ? fileRef(named.target, files) : null;
	const search = ref && codeLinkSearch(ref, props.head, files, patchsets);
	if (!ref || !search) return <>{label.nodes}</>;
	return <FileLink refTo={ref} search={search} label={label} />;
}
