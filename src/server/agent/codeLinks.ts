import {
	type CodeAddress,
	parseCodeAddress,
	samePr,
	sameRepo,
} from "../../shared/codeRef.js";
import { codeLinksIn } from "../../shared/codeRefLinks.js";
import { clonePath, isCloning, missingCommits } from "../clone.js";
import { type PrRef, runGh } from "../gh.js";
import { commitOfPr } from "../prCommits.js";
import type { OtherPrs } from "./otherPrs.js";

/**
 * The check on the code links (`crb:code/…`, src/shared/codeRef.ts) in a
 * text the agent sends (CAR-267): the PR, the commits, the file and the
 * lines must exist, and the commit be one of the PR's, or the text is refused and the agent fixes it. Only
 * what crb knows is wrong is refused: what can't be checked now (GitHub
 * unreachable, a rate limit, a clone still running) goes through, so an
 * answer is never lost to a network failure, and a click says what's
 * wrong. It reads crb's clones and asks GitHub; it never clones or fetches.
 */

/** Its lines, or why a file has none to link to. */
export type FileLinesRead =
	{ lines: string[] } | "missing" | "binary" | { tooLarge: number };

export interface LinkReads {
	/** The PR under review, and its clone. */
	here: PrRef;
	clone: string;
	/** The heads of the reviewer's patch sets there; null when they can't be read. */
	patchsetHeads(): Promise<ReadonlySet<string> | null>;
	fileLines(
		clone: string,
		commit: string,
		path: string,
	): Promise<FileLinesRead>;
	/** The PR's head there, as last read. */
	head: string;
	others: Pick<OtherPrs, "headOf">;
}

/** How long the whole check may take; what isn't checked by then goes through. */
const CHECK_MS = 10_000;
/** Links asked about at once. */
const AT_ONCE = 4;

/** What GitHub says of an address's parts. */
interface GithubSays {
	/** The reviewer can read the repo. */
	repo: boolean;
	pr: boolean;
	/** The address's commits GitHub hasn't. */
	gone: string[];
	file: FileLinesRead | "unknown";
}

const rec = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/** GraphQL's errors are all of parts GitHub hasn't: the rest is an answer. */
function onlyNotFound(stdout: string): boolean {
	try {
		const { errors } = rec(JSON.parse(stdout));
		return (
			Array.isArray(errors) &&
			errors.length > 0 &&
			errors.every((e) => rec(e).type === "NOT_FOUND")
		);
	} catch {
		return false;
	}
}

const commitsOf = (a: CodeAddress): string[] => [
	...new Set([a.commit, ...[a.base, a.from].filter((x) => x !== undefined)]),
];

const countedOn = (a: CodeAddress): string =>
	a.side === "LEFT" ? (a.base ?? a.commit) : a.commit;

/** The PR, commits and file of an address, in one read of GitHub. Throws when it can't be asked. */
async function askGithub(
	a: CodeAddress,
	signal: AbortSignal,
): Promise<GithubSays> {
	const commits = commitsOf(a);
	const query = `query CodeAt($owner: String!, $name: String!, $number: Int!, $file: String!, ${commits.map((_, i) => `$c${i}: GitObjectID!`).join(", ")}) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { number } ${commits.map((_, i) => `c${i}: object(oid: $c${i}) { __typename }`).join(" ")} file: object(expression: $file) { ... on Blob { text isBinary isTruncated } } } }`;
	const out = await runGh(
		[
			"api",
			"graphql",
			"-f",
			`query=${query}`,
			"-f",
			`owner=${a.owner}`,
			"-f",
			`name=${a.repo}`,
			"-F",
			`number=${a.number}`,
			"-f",
			`file=${countedOn(a)}:${a.path}`,
			...commits.flatMap((c, i) => ["-f", `c${i}=${c}`]),
		],
		{ what: "a linked file", signal, partial: onlyNotFound },
	);
	const repo = rec(rec(JSON.parse(out)).data).repository;
	const r = rec(repo);
	const file = rec(r.file);
	return {
		repo: repo !== null && repo !== undefined,
		pr: rec(r.pullRequest).number === a.number,
		gone: commits.filter((_, i) => rec(r[`c${i}`]).__typename !== "Commit"),
		file: !r.file
			? "missing"
			: file.isBinary === true
				? "binary"
				: typeof file.text !== "string" || file.isTruncated === true
					? "unknown"
					: { lines: file.text.replace(/\n$/, "").split("\n") },
	};
}

const short = (oid: string) => oid.slice(0, 7);

/** What is wrong with the file or lines, if anything. */
function fileProblem(
	a: CodeAddress,
	file: FileLinesRead | "unknown",
): string | null {
	const at = `${a.path} at ${short(countedOn(a))}`;
	if (file === "missing") return `there is no ${at}`;
	if (file === "binary") return `${at} is a binary file`;
	if (file === "unknown" || "tooLarge" in file) return null;
	return a.end > file.lines.length
		? `${at} has only ${file.lines.length} lines`
		: null;
}

/** Why address `a` can't open, or null: it can, as far as crb can tell now. */
async function problemOf(
	a: CodeAddress,
	reads: LinkReads,
	signal: AbortSignal,
): Promise<string | null> {
	const ours = samePr(a, reads.here);
	const patchsets = ours ? await reads.patchsetHeads() : null;
	if (ours && a.from !== undefined) {
		if (patchsets && !patchsets.has(a.from)) {
			return `from (${short(a.from)}) is no patch set's head`;
		}
	}
	const clone = sameRepo(a, reads.here)
		? reads.clone
		: isCloning(a.owner, a.repo)
			? null
			: clonePath(a.owner, a.repo);
	const local =
		clone !== null &&
		(await missingCommits(clone, commitsOf(a), signal).then(
			(missing) => missing.length === 0,
			// No clone of it, or git couldn't say: GitHub is asked.
			() => false,
		));
	if (local && clone !== null) {
		const problem = fileProblem(
			a,
			await reads.fileLines(clone, countedOn(a), a.path),
		);
		if (problem) return problem;
		// A commit of another PR would open under this one's name, and a
		// mark there start its patch set on it: refused once proven.
		const now = ours ? reads.head : await reads.others.headOf(a);
		const { of } = patchsets?.has(a.commit)
			? { of: true }
			: await commitOfPr(
					clone,
					a,
					a.commit,
					[...(patchsets ?? [])],
					now,
					signal,
				);
		if (of === false) {
			return `${short(a.commit)} isn't a commit of ${a.owner}/${a.repo}#${a.number}`;
		}
		if (ours || now !== undefined || of === true) return null;
	}
	const said = await askGithub(a, signal);
	if (!ours && !said.pr) {
		return `there is no ${a.owner}/${a.repo}#${a.number} the reviewer can read`;
	}
	if (local || !said.repo) return null;
	return said.gone.length > 0
		? `GitHub has no commit ${said.gone.map(short).join(", ")} in ${a.owner}/${a.repo}`
		: fileProblem(a, said.file);
}

/** The code links of `texts` that crb knows can't open, each with why; [] for none. */
export async function badCodeLinks(
	texts: readonly string[],
	reads: LinkReads,
	checkMs = CHECK_MS,
): Promise<{ link: string; why: string }[]> {
	const links = [...new Set(texts.flatMap(codeLinksIn))];
	if (links.length === 0) return [];
	const bad: { link: string; why: string }[] = [];
	// What is no address needs no time and no answer: never let through.
	const queue: { link: string; a: CodeAddress }[] = [];
	for (const link of links) {
		const a = parseCodeAddress(link);
		if (a) queue.push({ link, a });
		else bad.push({ link, why: "not a code link crb can open" });
	}
	const signal = AbortSignal.timeout(checkMs);
	const late = new Promise<null>((resolve) => {
		signal.addEventListener("abort", () => resolve(null), { once: true });
	});
	const worker = async () => {
		for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
			const why = await Promise.race([
				problemOf(at.a, reads, signal).catch((error: unknown) => {
					console.warn(
						`crb: a code link wasn't checked: ${(error as Error).message.split("\n")[0]}`,
					);
					return null;
				}),
				late,
			]);
			if (why !== null) bad.push({ link: at.link, why });
		}
	};
	await Promise.all(Array.from({ length: AT_ONCE }, worker));
	return bad;
}
