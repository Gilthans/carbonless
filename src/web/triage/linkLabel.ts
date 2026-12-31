import { cleanName } from "../../shared/text";

/** Up to this an address reads whole. */
const WHOLE = 48;
/** The longest host, and last part of the rest, that isn't cut itself. */
const HOST = 36;
const LAST = 40;

/**
 * What a link's chip says of its address (CAR-604): the host it opens, and
 * the rest with its middle cut ("host/…/after.svg"), so that two that differ
 * at the end read differently. Every cut shows as "…". Nothing is decoded:
 * as the address is written, no part passes for another. A long host keeps
 * its end, which says whose it is. The tooltip has the whole address.
 */
export function linkLabel(link: string): { host: string; rest: string } {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return { host: cleanName(link), rest: "" };
	}
	const { host, pathname, search, hash } = url;
	if (!host) return { host: cleanName(link), rest: "" };
	const shown =
		host.length > HOST ? `…${host.slice(host.length - HOST + 1)}` : host;
	const after = search + hash;
	if (pathname + after === "/") return { host: shown, rest: "" };
	if (host.length + pathname.length + after.length <= WHOLE) {
		return { host: shown, rest: pathname + after };
	}
	const last = /[^/]*\/?$/.exec(pathname)?.[0] ?? "";
	const lead = pathname.length === last.length + 1 ? "/" : "/…/";
	return { host: shown, rest: lead + middleCut(last + after) };
}

const middleCut = (text: string): string =>
	text.length <= LAST
		? text
		: `${text.slice(0, LAST / 2 - 1)}…${text.slice(-LAST / 2)}`;
