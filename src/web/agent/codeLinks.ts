/**
 * Code links in an agent's answer: `path:line` and `path:start-end`, in
 * inline code or bare text, for paths in the PR only. The link is built
 * here from the matched path and numbers (after checking the path against
 * the PR's files), never from an href the agent wrote; the page follows it
 * through the router. Only these two forms are recognised, and a bare
 * `path` too where the caller asks for it (a glossary definition,
 * CAR-357): then only one exactly among the paths it gives.
 */
import { type CodeAddress, MAX_LINE } from "../../shared/codeRef";
import type { FilesSearch } from "../files/landing";

export interface CodeRef {
	path: string;
	/** The lines; none for a bare path (the file, at its top). */
	start?: number;
	end?: number;
}

const OID = /^[0-9a-f]{40}$/;

/** `path:line` or `path:start-end`, not part of a longer word or path. */
const CODE_REF =
	/(?<![\w./@+-])((?:[\w@+-]+[./])*[\w@+-]+(?:\.[\w@+-]+)*):(\d+)(?:-(\d+))?(?![\w-])/g;

/** A bare path: the same shape as CODE_REF's, with no `:line` after it. */
const PATH_REF =
	/(?<![\w./@+-])((?:[\w@+-]+[./])*[\w@+-]+(?:\.[\w@+-]+)*)(?![\w/@+-]|:\d)/g;

type Found = { index: number; length: number; ref: CodeRef };

/**
 * The refs of one piece of text, with where each sits, in order. With
 * `paths`, a bare path also counts, but only one exactly among them (a
 * word is never taken for a path unless the PR has a file of that name).
 */
function findCodeRefs(text: string, paths?: ReadonlySet<string>): Found[] {
	const out: Found[] = [];
	for (const m of text.matchAll(CODE_REF)) {
		const a = Number(m[2]);
		const b = m[3] === undefined ? a : Number(m[3]);
		if (!Number.isSafeInteger(a) || a < 1 || a > MAX_LINE) continue;
		// A reversed range (`20-12`) is the same lines; an end past any sane
		// line is dropped (the start alone).
		const end = Number.isSafeInteger(b) && b >= 1 && b <= MAX_LINE ? b : a;
		out.push({
			index: m.index,
			length: m[0].length,
			ref: {
				path: m[1] as string,
				start: Math.min(a, end),
				end: Math.max(a, end),
			},
		});
	}
	if (!paths?.size) return out;
	for (const m of text.matchAll(PATH_REF)) {
		const path = m[1] as string;
		if (!paths.has(path)) continue;
		const inside = out.some(
			(f) => m.index < f.index + f.length && f.index < m.index + m[0].length,
		);
		if (!inside)
			out.push({ index: m.index, length: m[0].length, ref: { path } });
	}
	return out.sort((a, b) => a.index - b.index);
}

/**
 * Where a ref lands in Files changed: the answer's head (`ps` when it is a
 * patch set's, else `head`), or the reviewer's current view without one
 * (older messages); null for a path not in the PR.
 */
export function codeLinkSearch(
	ref: CodeRef,
	head: string | undefined,
	files: ReadonlySet<string>,
	patchsets: readonly { number: number; head: string }[],
): FilesSearch | null {
	if (!files.has(ref.path)) return null;
	const search: FilesSearch = { path: ref.path };
	if (ref.start !== undefined) {
		search.line = ref.start;
		search.side = "RIGHT";
		// A range lands highlighted through its last line (CAR-126).
		if (ref.end !== undefined && ref.end > ref.start) {
			search.end = ref.end;
		}
	}
	if (head !== undefined && OID.test(head)) {
		const ps = patchsets.find((p) => p.head === head);
		if (ps) search.ps = ps.number;
		else search.head = head;
	}
	return search;
}

/** The lines an address names, as a landing takes them. */
const addressLines = (a: CodeAddress): FilesSearch => ({
	path: a.path,
	line: a.start,
	side: a.side,
	...(a.end > a.start ? { end: a.end } : {}),
	...(a.base !== undefined ? { base: a.base } : {}),
});

/** The patch set at a commit; of two (a retarget), the one on merge base `base`. */
export function patchsetAt<P extends { head: string; mergeBase?: string }>(
	patchsets: readonly P[],
	commit: string,
	base: string | undefined,
): P | undefined {
	const at = patchsets.filter((p) => p.head === commit);
	return at.find((p) => p.mergeBase === base) ?? at[0];
}

/**
 * Where a code address of this PR lands (CAR-267): its lines, in the
 * comparison the agent read. That is the patch set at its commit (the one
 * on its merge base, of two), else the commit itself; against the base
 * branch, or since the patch set `from` names. One that names none of the
 * reviewer's (another reviewer's text) shows the full diff: the same code.
 */
export function addressSearch(
	a: CodeAddress,
	patchsets: readonly { number: number; head: string; mergeBase?: string }[],
): FilesSearch {
	const ps = patchsetAt(patchsets, a.commit, a.base);
	const from = patchsets.find((p) => p.head === a.from);
	return {
		...addressLines(a),
		...(ps ? { ps: ps.number } : { head: a.commit }),
		from: from?.number ?? "branch",
	};
}

/** What the opening page of another PR is told to land on (OpeningPage). */
export interface OpeningSearch
	extends Pick<
		FilesSearch,
		"path" | "line" | "end" | "side" | "base" | "commit"
	> {
	/** The since view's earlier patch set, by its head (`from` there is its number). */
	since?: string;
}

export const openingSearch = (a: CodeAddress): OpeningSearch => ({
	commit: a.commit,
	...addressLines(a),
	...(a.from !== undefined ? { since: a.from } : {}),
});

/** codeLinkSearch as the query string of the Files changed URL. */
export function codeLinkTarget(
	ref: CodeRef,
	head: string | undefined,
	files: ReadonlySet<string>,
	patchsets: readonly { number: number; head: string }[],
): string | null {
	const search = codeLinkSearch(ref, head, files, patchsets);
	if (!search) return null;
	const params = new URLSearchParams();
	for (const [k, v] of Object.entries(search)) params.set(k, String(v));
	return `?${params}`;
}

/** Links, `pre`, and what React draws in a mount (a citation, a code link). */
export const LEFT_ALONE = "a, pre, [data-cite], [data-code-link]";

/**
 * Wraps the refs in rendered (already sanitised) prose in links made by
 * `make`: whole inline `code` that is a ref, and refs in bare text. Text in
 * existing links, `pre` and other code is left alone. `paths`: a bare path
 * among them is a ref too (findCodeRefs).
 */
export function linkCodeRefs(
	root: HTMLElement | DocumentFragment,
	make: (ref: CodeRef, label: Node) => HTMLElement | null,
	opts: { paths?: ReadonlySet<string> } = {},
): void {
	const doc = root.ownerDocument;
	const inLink = (n: Node) => n.parentElement?.closest(LEFT_ALONE) != null;
	for (const code of root.querySelectorAll("code")) {
		if (inLink(code)) continue;
		const found = findCodeRefs(code.textContent ?? "", opts.paths);
		const only = found[0];
		if (
			!only ||
			found.length !== 1 ||
			only.length !== code.textContent?.length
		) {
			continue;
		}
		const link = make(only.ref, code);
		if (!link) continue;
		code.replaceWith(link);
		link.append(code);
	}
	const texts: Text[] = [];
	const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		if (!n.parentElement?.closest(`code, ${LEFT_ALONE}`)) {
			texts.push(n as Text);
		}
	}
	for (const text of texts) {
		const found = findCodeRefs(text.data, opts.paths);
		if (!found.length) continue;
		const pieces: Node[] = [];
		let at = 0;
		for (const f of found) {
			const label = doc.createTextNode(
				text.data.slice(f.index, f.index + f.length),
			);
			const link = make(f.ref, label);
			if (!link) continue;
			if (f.index > at)
				pieces.push(doc.createTextNode(text.data.slice(at, f.index)));
			link.append(label);
			pieces.push(link);
			at = f.index + f.length;
		}
		if (!pieces.length) continue;
		if (at < text.data.length)
			pieces.push(doc.createTextNode(text.data.slice(at)));
		text.replaceWith(...pieces);
	}
}
