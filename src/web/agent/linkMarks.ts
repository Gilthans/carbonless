/**
 * Markdown links whose address names code (CAR-267, src/shared/codeRef.ts),
 * carried through the sanitizer, which keeps no address but a web one: the
 * renderer gives each a marker address (https, on a host no text can name,
 * with a nonce fresh for each render), and after sanitizing each marked
 * link is read back as what it named. The text's own address is never
 * used, and no marker survives (scrub).
 */
import {
	type CodeAddress,
	isCodeAddress,
	lineRange,
	parseCodeAddress,
	parsePathLines,
} from "../../shared/codeRef";
import type { CodeRef } from "./codeLinks";

/** What a code link whose address isn't one says. */
export const BAD_CODE_LINK = "Not a code link crb can open";

/** What a link's address names: code in any PR, `path:line` as written, or no code crb can open. */
export type NamedCode =
	| { kind: "code"; address: CodeAddress }
	| { kind: "file"; target: string }
	| { kind: "bad" };

/** What a link names, in crb's words: for one whose own say nothing. */
export const namedWords = (named: NamedCode): string =>
	named.kind === "code"
		? `${named.address.path}:${lineRange(named.address)}`
		: named.kind === "file"
			? named.target
			: BAD_CODE_LINK;

/** An address as named code; null for any other link. */
export function namedCode(href: string): NamedCode | null {
	if (isCodeAddress(href)) {
		const address = parseCodeAddress(href);
		return address ? { kind: "code", address } : { kind: "bad" };
	}
	if (/^(https?|mailto):/i.test(href) || !parsePathLines(href)) return null;
	return { kind: "file", target: href };
}

/**
 * `path:line` as a line of the PR's files: the path exactly one of `paths`,
 * as written or percent-decoded; else null.
 */
export function fileRef(
	target: string,
	paths: ReadonlySet<string>,
): CodeRef | null {
	const ref = parsePathLines(target);
	if (!ref) return null;
	if (paths.has(ref.path)) return ref;
	try {
		const path = decodeURIComponent(ref.path);
		return paths.has(path) ? { ...ref, path } : null;
	} catch {
		return null;
	}
}

/** The host of a marker address: `.invalid` never resolves. */
const MARK_HOST = "crb-ref.invalid";

function freshNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One render's marked links, each with what it named. */
export class LinkMarks<T> {
	readonly #nonce = freshNonce();
	readonly #of: T[] = [];

	/** A marker address for `of`. */
	href(of: T): string {
		return `https://${MARK_HOST}/${this.#nonce}/${this.#of.push(of) - 1}`;
	}

	/**
	 * What a sanitized link was marked with; null for a marker address the
	 * text wrote itself (no nonce it could know), undefined for any other.
	 */
	read(a: Element): T | null | undefined {
		let url: URL;
		try {
			url = new URL(a.getAttribute("href") ?? "");
		} catch {
			return undefined;
		}
		if (url.hostname !== MARK_HOST) return undefined;
		const [, nonce, at] = url.pathname.split("/");
		return nonce === this.#nonce && /^[0-9]+$/.test(at ?? "")
			? (this.#of[Number(at)] ?? null)
			: null;
	}

	/**
	 * What is left of the marker addresses in the output: in text (a raw
	 * `<textarea>` held one), `textOf` what it named; an attribute holding
	 * one (an address a raw block left open swallowed it into) is removed,
	 * never given a file's path.
	 */
	scrub(root: HTMLElement, textOf: (of: T) => string): void {
		if (!this.#of.length || !root.innerHTML.includes(this.#nonce)) return;
		const marker = new RegExp(
			`https?://${MARK_HOST.replaceAll(".", "\\.")}/${this.#nonce}/([0-9]+)`,
			"gi",
		);
		const walker = root.ownerDocument.createTreeWalker(
			root,
			NodeFilter.SHOW_TEXT,
		);
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			const text = n as Text;
			if (!text.data.includes(this.#nonce)) continue;
			text.data = text.data.replace(marker, (_, at: string) => {
				const of = this.#of[Number(at)];
				return of === undefined ? "" : textOf(of);
			});
		}
		for (const el of root.querySelectorAll("*")) {
			for (const attr of [...el.attributes]) {
				// Never a path in an attribute (an address among them): gone.
				if (attr.value.includes(this.#nonce)) el.removeAttribute(attr.name);
			}
		}
	}
}
