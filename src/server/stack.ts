import type { PrStack, StackPr } from "../shared/stack.js";
import { GhError } from "./errors.js";
import { runGh } from "./gh.js";

/**
 * A PR's stack as GitHub has it (src/shared/stack.ts), from the chain of
 * its repo's PRs each based on the branch of the one below. Read from
 * GitHub's PR facts alone, never the shape of history (principle 7). A PR
 * on the trunk with nothing above it takes one query.
 */

/** Steps down or up at most: past any stack a person reviews. */
const MAX_STEPS = 20;
/** PRs listed above at most. */
const MAX_ABOVE = 50;
/** PRs read per branch. */
const PER_BRANCH = 20;

interface Node {
	number: number;
	title: string;
	state: "OPEN" | "MERGED" | "CLOSED";
	isDraft: boolean;
	headRefName: string;
	headRefOid: string;
	baseRefName: string;
	isCrossRepository: boolean;
}

interface Answer {
	defaultBranch: string | null;
	/** PRs whose head is the branch asked `down` for, newest first, and its tip. */
	down: Node[];
	tip: string | null;
	/** Open PRs based on each branch asked `up` for. */
	up: Node[][];
	more: boolean;
}

const NODE =
	"nodes { number title state isDraft headRefName headRefOid baseRefName isCrossRepository }";

const rec = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

const nodesOf = (connection: unknown): Node[] => {
	const { nodes } = rec(connection);
	return Array.isArray(nodes)
		? nodes.filter((n) => typeof rec(n).number === "number")
		: [];
};

async function ask(
	repo: { owner: string; repo: string },
	down: string | null,
	up: readonly string[],
	signal?: AbortSignal,
): Promise<Answer> {
	const vars = ["$owner: String!", "$name: String!"];
	const parts = ["defaultBranchRef { name }"];
	const args = ["-f", `owner=${repo.owner}`, "-f", `name=${repo.repo}`];
	if (down !== null) {
		vars.push("$down: String!", "$downRef: String!");
		args.push("-f", `down=${down}`, "-f", `downRef=refs/heads/${down}`);
		parts.push(
			"tip: ref(qualifiedName: $downRef) { target { oid } }",
			`down: pullRequests(headRefName: $down, first: ${PER_BRANCH}, orderBy: {field: CREATED_AT, direction: DESC}) { ${NODE} }`,
		);
	}
	up.forEach((branch, i) => {
		vars.push(`$up${i}: String!`);
		args.push("-f", `up${i}=${branch}`);
		parts.push(
			`up${i}: pullRequests(baseRefName: $up${i}, states: [OPEN], first: ${PER_BRANCH}, orderBy: {field: CREATED_AT, direction: ASC}) { totalCount ${NODE} }`,
		);
	});
	const query = `query PrStack(${vars.join(", ")}) { repository(owner: $owner, name: $name) { ${parts.join(" ")} } }`;
	const out = await runGh(["api", "graphql", "-f", `query=${query}`, ...args], {
		what: "the PR's stack",
		...(signal ? { signal } : {}),
	});
	let r: Record<string, unknown>;
	try {
		r = rec(rec(rec(JSON.parse(out)).data).repository);
	} catch {
		throw new GhError("gh returned output that is not JSON");
	}
	const name = rec(r.defaultBranchRef).name;
	const tip = rec(rec(r.tip).target).oid;
	return {
		defaultBranch: typeof name === "string" ? name : null,
		down: nodesOf(r.down),
		tip: typeof tip === "string" ? tip : null,
		up: up.map((_, i) => nodesOf(r[`up${i}`])),
		more: up.some((_, i) => Number(rec(r[`up${i}`]).totalCount) > PER_BRANCH),
	};
}

const stackPr = (n: Node): StackPr => ({
	number: n.number,
	title: n.title,
	head: { branch: n.headRefName, commit: n.headRefOid },
	base: n.baseRefName,
	state:
		n.state === "MERGED"
			? "merged"
			: n.state === "CLOSED"
				? "closed"
				: n.isDraft
					? "draft"
					: "open",
	...(n.isCrossRepository ? { fork: true as const } : {}),
});

/**
 * The PR below on `branch`: the one open PR whose head it is, else one that
 * landed at the branch's present tip (the PR above still targets it); why
 * the chain ends there otherwise. A branch that moved on since its PR
 * landed (a long-lived one) is a trunk of its own.
 */
function below(
	branch: string,
	{ down, tip }: Pick<Answer, "down" | "tip">,
	seen: ReadonlySet<number>,
): { pr?: Node; stopped?: string } {
	const own = down.filter(
		(n) =>
			!n.isCrossRepository && n.headRefName === branch && !seen.has(n.number),
	);
	const open = own.filter((n) => n.state === "OPEN");
	if (open.length > 1) {
		return {
			stopped: `${open.map((n) => `#${n.number}`).join(" and ")} are both open from ${branch}`,
		};
	}
	if (open[0]) return { pr: open[0] };
	const atTip = own.filter((n) => tip !== null && n.headRefOid === tip);
	const merged = atTip.find((n) => n.state === "MERGED");
	if (merged) return { pr: merged };
	const closed = atTip.find((n) => n.state === "CLOSED");
	return closed
		? { stopped: `#${closed.number}, from ${branch}, is closed` }
		: {};
}

export async function readStack(
	pr: {
		owner: string;
		repo: string;
		number: number;
		baseBranch: string;
		headBranch: string;
		/** `owner/repo` of its head: a fork's has nothing above it here. */
		headRepo: string;
	},
	signal?: AbortSignal,
): Promise<PrStack> {
	const seen = new Set([pr.number]);
	const lower: StackPr[] = [];
	const above: StackPr[] = [];
	let trunk = pr.baseBranch;
	let down: string | null = pr.baseBranch;
	let up =
		pr.headRepo.toLowerCase() === `${pr.owner}/${pr.repo}`.toLowerCase()
			? [pr.headBranch]
			: [];
	let stopped: string | undefined;
	let truncated = false;
	for (let step = 0; down !== null || up.length > 0; step++) {
		if (step === MAX_STEPS) {
			truncated = true;
			break;
		}
		const got: Answer = await ask(pr, down, up, signal);
		if (down !== null) {
			// Nothing sits below the default branch, whatever PRs came from it.
			const found: ReturnType<typeof below> =
				down === got.defaultBranch ? {} : below(down, got, seen);
			stopped = found.stopped;
			if (found.pr) {
				seen.add(found.pr.number);
				lower.unshift(stackPr(found.pr));
				trunk = found.pr.baseRefName;
				down = trunk;
			} else down = null;
		}
		const next: string[] = [];
		up.forEach((branch, i) => {
			if (branch === got.defaultBranch) return;
			for (const n of got.up[i] ?? []) {
				if (seen.has(n.number)) continue;
				if (above.length === MAX_ABOVE) {
					truncated = true;
					return;
				}
				seen.add(n.number);
				above.push(stackPr(n));
				if (!n.isCrossRepository) next.push(n.headRefName);
			}
		});
		truncated ||= got.more;
		up = [...new Set(next)];
	}
	return {
		trunk,
		below: lower,
		above,
		...(stopped ? { stopped } : {}),
		...(truncated ? { truncated: true as const } : {}),
	};
}
