/**
 * Code links in an agent's answer: `path:line` and `path:start-end`, in
 * inline code or bare text, for paths in the PR only. The link is built
 * here from the matched path and numbers (after checking the path against
 * the PR's files), never from an href the agent wrote; the page follows it
 * through the router. Only these two forms are recognised, and a bare
 * `path` too where the caller asks for it (a glossary definition,
 * CAR-357): then only one exactly among the paths it gives.
 */
import { type FilesSearch, MAX_LINE, MAX_RANGE } from "../files/landing";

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
		// A range lands highlighted through its last line (CAR-126); one
		// longer than a link may name lands on its first line alone.
		if (
			ref.end !== undefined &&
			ref.end > ref.start &&
			ref.end - ref.start <= MAX_RANGE
		) {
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
	// A citation's mount (`[data-cite]`, its label drawn by React) is left alone too.
	const inLink = (n: Node) =>
		n.parentElement?.closest("a, pre, [data-cite]") != null;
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
		if (!n.parentElement?.closest("a, pre, code, [data-cite]")) {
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
