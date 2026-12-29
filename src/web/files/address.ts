import { type FilesSearch, parseFilesSearch } from "./landing";
import type { PickedLine, Picks } from "./linePicks";

/**
 * The address follows the file the reader opened and the picked line or range
 * (CAR-449), so a copied link opens what the reader sees. Each write
 * replaces the history entry (Back is as before), marked as the page's own
 * (`OWN` in its history state) so it isn't taken for a link to land on.
 */

/** History state key of a navigation the Files page made itself. */
const OWN = "crbOwn";

/** The history state an own write carries. */
export const ownState = () => ({ [OWN]: true }) as Record<string, unknown>;

/**
 * What the landing effect keys on: each navigation's own key, but one
 * value for all of the page's own writes, so they neither land nor
 * re-render the page.
 */
export function navToken(state: unknown): string {
	const s = (state ?? {}) as Record<string, unknown>;
	if (s[OWN] === true) return "own";
	const key = s.__TSR_key ?? s.key;
	return typeof key === "string" ? key : "";
}

/** The address's part this module writes: the file and its line or range. */
export type Address = Pick<
	FilesSearch,
	"path" | "line" | "side" | "end" | "endSide"
>;

const FIELDS = ["path", "line", "side", "end", "endSide"] as const;

export function addressOf(search: FilesSearch): Address {
	const out: Address = {};
	for (const k of FIELDS) {
		if (search[k] !== undefined) Object.assign(out, { [k]: search[k] });
	}
	return out;
}

/** The address part of a search as the router holds it (untrusted strings). */
export const parseAddressSearch = (raw: unknown) =>
	addressOf(parseFilesSearch((raw ?? {}) as Record<string, unknown>));

export const sameAddress = (a: Address, b: Address) =>
	FIELDS.every((k) => a[k] === b[k]);

/**
 * The search with `address` in place of any landing: the comparison
 * (`ps`, `head`, `from`) and the page (`chapter`) kept, one-shot params (a
 * conversation, a thread, `moved`) dropped.
 */
export function withAddress(prev: FilesSearch, address: Address): FilesSearch {
	const { ps, head, from, chapter } = prev;
	return { ps, head, from, chapter, ...address };
}

/**
 * A picked line's number as a link names it: GitHub's. A since view's old
 * line counts in the base (`base`, as landing.ts reads it); null when the
 * line has none there (only the compared patch set had it).
 */
function linkLine(l: PickedLine): number | null {
	if (l.side === "LEFT" && l.base !== undefined) {
		return typeof l.base === "number" ? l.base : null;
	}
	return l.line;
}

/**
 * The address of picked lines: their first line, and their last as `end`
 * (its side as `endSide` when another). A line a link can't name leaves
 * the file alone.
 */
export function addressOfPicks(picks: Picks): Address {
	const first = picks.lines[0];
	const last = picks.lines[picks.lines.length - 1];
	if (!first || !last) return { path: picks.path };
	const line = linkLine(first);
	const end = linkLine(last);
	if (line === null || end === null) return { path: picks.path };
	const out: Address = { path: picks.path, line, side: first.side };
	if (picks.lines.length > 1) {
		out.end = end;
		if (last.side !== first.side) out.endSide = last.side;
	}
	return out;
}

export interface SyncInput {
	/** The file the reader opened (the one open file), by path. */
	current: string | undefined;
	picks: Picks | null;
}

/**
 * What the address should say as the reader moves: the picked lines once
 * picked (in whichever file), while the file opened is theirs or
 * hasn't moved since the pick; else that file alone (back in the picked
 * file, the pick leads again). `next` returns an address only when it
 * changes.
 */
export class AddressSync {
	private picks: Picks | null = null;
	private current: string | undefined;
	private pickLeads = false;
	private last: Address | null = null;

	/**
	 * Starts from `input` (a link just landed, or the page shown): `next`
	 * writes nothing for it. Returns what it wants the address to say, for
	 * an address that names no file at all.
	 */
	reset(input: SyncInput): Address | null {
		this.picks = input.picks;
		this.current = input.current;
		this.pickLeads = input.picks !== null && input.picks.path === input.current;
		this.last = this.wanted();
		return this.last;
	}

	next(input: SyncInput): Address | null {
		if (input.current !== this.current) {
			this.current = input.current;
			this.pickLeads =
				input.picks !== null && input.picks.path === input.current;
		}
		if (input.picks !== this.picks) {
			this.picks = input.picks;
			this.pickLeads = input.picks !== null;
		}
		const wanted = this.wanted();
		if (!wanted || (this.last && sameAddress(wanted, this.last))) return null;
		this.last = wanted;
		return wanted;
	}

	/** What the address should say now (as last written or started from). */
	now(): Address | null {
		return this.last;
	}

	private wanted(): Address | null {
		if (this.pickLeads && this.picks) return addressOfPicks(this.picks);
		// No file open: the address names none.
		return this.current === undefined ? {} : { path: this.current };
	}
}
