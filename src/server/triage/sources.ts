/**
 * Whether the evidence's sources are real (CAR-604, spec "Source kinds",
 * call 5): each is looked up in the review as it is at the analyzed head,
 * and one that isn't there is refused with why, so an agent can't present
 * what it made up. Paths, names and addresses here are the agent's: only
 * compared, or, a path, read inside the head's tree by the session.
 */
import { cleanDefinition, quoted } from "../../shared/text.js";
import type { Analysis, Source } from "../../shared/triage.js";
import { sourceProblem } from "../../shared/triageLimits.js";
import type { FileSummary, PrOverview } from "../../shared/types.js";
import { oneError } from "../oneError.js";
import { sourcedItems, type TriageCheck } from "./check.js";
import { shownCheck, shownText } from "./shown.js";

/** A CI check of the head: its name and state, as the page has them. */
export type HeadCheck = Pick<PrOverview["checks"][number], "name" | "status">;

/** The review at one head, as the sources are looked up in it (Session). */
export interface SourceContext {
	head: string;
	/** The merge base. */
	base: string;
	/** The PR's diff. */
	files: readonly Pick<FileSummary, "path" | "oldPath" | "status">[];
	/** Every artifact version of the review, whatever commit it is on. */
	artifacts(): Promise<
		readonly { path: string; side: "base" | "head"; commit: string }[]
	>;
	/** Bytes of the file at `path` in the head's tree; null when none is there. */
	fileSize(path: string): Promise<number | null>;
	/** Lines of that file; null for a binary one. */
	lineCount(path: string): Promise<number | null>;
	/** The head's CI checks. */
	checks(): Promise<readonly HeadCheck[]>;
	/** The PR's description, its Markdown. */
	description(): Promise<string>;
	/** Every comment others can see, with each id it goes by. */
	comments(): Promise<readonly { ids: readonly string[]; body: string }[]>;
}

/** `ctx` reading each thing once, for all the items of one analysis. */
export function onceEach(ctx: SourceContext): SourceContext {
	const once = <T>(read: () => Promise<T>) => {
		let out: Promise<T> | undefined;
		return () => {
			out ??= read();
			return out;
		};
	};
	const oncePer = <T>(read: (path: string) => Promise<T>) => {
		const out = new Map<string, Promise<T>>();
		return (path: string) => {
			const known = out.get(path) ?? read(path);
			out.set(path, known);
			return known;
		};
	};
	return {
		head: ctx.head,
		base: ctx.base,
		files: ctx.files,
		artifacts: once(() => ctx.artifacts()),
		fileSize: oncePer((path) => ctx.fileSize(path)),
		lineCount: oncePer((path) => ctx.lineCount(path)),
		checks: once(() => ctx.checks()),
		description: once(() => ctx.description()),
		comments: once(() => ctx.comments()),
	};
}

/**
 * Why each source is refused, or null when it resolves. One that couldn't
 * be looked up (GitHub didn't answer) is refused too, saying so.
 */
export const checkSources = (
	sources: readonly Source[],
	ctx: SourceContext,
): Promise<string | null>[] =>
	sources.map(async (source) => {
		const bad = sourceProblem(source);
		if (bad) return bad;
		try {
			return await problemOf(source, ctx);
		} catch (error) {
			return `couldn't be checked, try again: ${oneError(error)}`;
		}
	});

/** The sources of `analysis` that don't resolve in `ctx`, each by its item, with why. */
export async function sourceRefusals(
	analysis: Analysis,
	ctx: SourceContext,
): Promise<TriageCheck["refused"]> {
	const once = onceEach(ctx);
	const refused = await Promise.all(
		sourcedItems(analysis).map(async ({ item, sources }) => {
			const whys = await Promise.all(checkSources(sources, once));
			return whys.flatMap((why, i) =>
				why ? [{ item, why: `source ${i + 1}: ${why}` }] : [],
			);
		}),
	);
	return refused.flat();
}

async function problemOf(
	source: Source,
	ctx: SourceContext,
): Promise<string | null> {
	if ("artifact" in source) return artifactProblem(source, ctx);
	if ("file" in source) return fileProblem(source, ctx);
	if ("check" in source) {
		return checkProblem(source.check, await ctx.checks());
	}
	if ("description" in source) {
		const body = await ctx.description();
		const quote = folded(source.description);
		// As its author wrote it, or as crb showed it to the agent.
		return [body, shownText(body)].some((b) => folded(b).includes(quote))
			? null
			: `the quote ${quoted(source.description)} isn't in the PR's description`;
	}
	if ("comment" in source) {
		const { comment } = source;
		return (await ctx.comments()).some((c) => c.ids.includes(comment))
			? null
			: `no comment ${quoted(comment)} on the PR`;
	}
	const { link } = source;
	const found =
		holdsLink(await ctx.description(), link) ||
		(await ctx.comments()).some((c) => holdsLink(c.body, link));
	return found
		? null
		: `the link ${quoted(link)} is in neither the PR's description nor a comment`;
}

/** How many of the head's checks a refusal names. */
const CHECKS_NAMED = 20;

function checkProblem(
	name: string,
	checks: readonly HeadCheck[],
): string | null {
	if (checks.some((c) => c.name === name || shownCheck(c.name) === name)) {
		return null;
	}
	const names = [...new Set(checks.map((c) => shownCheck(c.name)))];
	if (names.length === 0) {
		return `no check ${quoted(name)}: the head has no checks`;
	}
	const some = names.slice(0, CHECKS_NAMED).map((n) => JSON.stringify(n));
	const more = names.length - some.length;
	return `no check ${quoted(name)} on the head: it has ${some.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

async function artifactProblem(
	{ artifact, side }: { artifact: string; side?: "base" | "head" },
	ctx: SourceContext,
): Promise<string | null> {
	const name = quoted(artifact);
	const all = (await ctx.artifacts()).filter(
		(a) => a.path === artifact && (side === undefined || a.side === side),
	);
	if (all.some((a) => a.commit === ctx[a.side])) return null;
	const where =
		side === "base"
			? "the merge base"
			: side === "head"
				? "the head"
				: "the head or the merge base";
	const [old] = all;
	return old
		? `the artifact ${name} is attached at ${old.commit.slice(0, 7)} only, not at ${where} now: attach it again with commit ${side === "base" ? ctx.base : ctx.head}`
		: `no artifact ${name} at ${where}`;
}

/** Past this a file isn't read to count its lines. */
const MAX_COUNTED_BYTES = 20 * 1024 * 1024;

async function fileProblem(
	{ file, range }: { file: string; range?: [number, number] },
	ctx: SourceContext,
): Promise<string | null> {
	const name = quoted(file);
	const changed = ctx.files.find((f) => f.path === file);
	if (changed?.status === "deleted") {
		return range
			? `lines of ${name}, which the PR deleted: name the file without lines`
			: null;
	}
	if (changed && !range) return null;
	const size = await ctx.fileSize(file);
	if (size === null) {
		// A submodule: in the diff, no file of the tree.
		if (changed) return `${name} has no lines`;
		const now = ctx.files.find((f) => f.oldPath === file);
		return now
			? `no file ${name} at the head: the PR renamed it to ${quoted(now.path)}`
			: `no file ${name} in the diff or at the head`;
	}
	if (!range) return null;
	if (size > MAX_COUNTED_BYTES)
		return `${name} is too large to check its lines`;
	const lines = await ctx.lineCount(file);
	if (lines === null) return `lines of ${name}, a binary file`;
	return range[1] > lines
		? `lines ${range[0]} to ${range[1]} of ${name}: it has ${lines} lines`
		: null;
}

/** A text as a quote is compared: cleaned as the quote is (and of the Arabic letter mark, which `triage` shows none of), its white space folded. */
const folded = (text: string) =>
	cleanDefinition(text)
		.replace(/\u061c/g, "")
		.replace(/\s+/g, " ");

/**
 * An address in Markdown or HTML: up to white space, a quote or bracket of
 * HTML, a table's bar, a code span's tick, or the `](` or `][` that ends a
 * link's text.
 */
const ADDRESS = /https?:\/\/(?:(?!\]\(|\]\[)[^\s<>"`|\\])+/gi;
/** What may close the sentence or the Markdown around an address, not the address. */
const CLOSING = /[.,:;!?'*_~)\]]/;
/** How many closing characters are tried off an address's end. */
const MAX_CLOSING = 10;

/**
 * Whether `text` holds the address `link`, whole: never as the start of a
 * longer one (`…/run/7` in `…/run/70`), nor inside another's query.
 */
export function holdsLink(text: string, link: string): boolean {
	const same = new Set([link]);
	const url = new URL(link);
	// A bare host with and without its slash.
	if (link === url.origin || link === `${url.origin}/`) {
		same.add(url.origin).add(`${url.origin}/`);
	}
	// As an HTML attribute writes it.
	for (const s of [...same]) same.add(s.replaceAll("&", "&amp;"));
	for (const [found] of text.matchAll(ADDRESS)) {
		let address = found;
		for (let i = 0; i <= MAX_CLOSING; i++) {
			if (same.has(address)) return true;
			if (!CLOSING.test(address.at(-1) ?? "")) break;
			address = address.slice(0, -1);
		}
	}
	return false;
}
