// Open Dependabot PRs before a release (CAR-611; docs/releasing.md,
// "Before promoting"): `pnpm release promote` refuses while any is open,
// listing each with its age and state, unless `--skip-dependabot "<why>"`
// says why they stay open (that reason and their numbers go into the promote
// run's summary). `pnpm release status` lists them too. Reads only: nothing
// here comments on, rebases or merges a PR.
// Io as a type only: release-lib.ts's promote imports this module.
import type { Io } from "./release-lib.js";

/** An open Dependabot PR, as `gh pr list --json` answers it. */
export type DependabotPull = {
	number: number;
	title: string;
	url?: string;
	createdAt: string;
	isDraft?: boolean;
	/** CLEAN, BEHIND, DIRTY, BLOCKED, UNSTABLE, DRAFT, HAS_HOOKS, UNKNOWN. */
	mergeStateStatus?: string;
	/** MERGEABLE, CONFLICTING, UNKNOWN. */
	mergeable?: string;
	statusCheckRollup?: {
		/** CheckRun: status + conclusion; StatusContext: state. */
		status?: string;
		conclusion?: string;
		state?: string;
	}[];
};

const FIELDS =
	"number,title,url,createdAt,isDraft,mergeStateStatus,mergeable,statusCheckRollup";

/** The open PRs by Dependabot on io.repo, oldest first. */
async function openDependabotPulls(io: Io): Promise<DependabotPull[]> {
	const args = [
		"pr",
		"list",
		"--repo",
		io.repo,
		"--author",
		"app/dependabot",
		"--state",
		"open",
		"--limit",
		"100",
		"--json",
		FIELDS,
	];
	const r = await io.run("gh", args);
	if (r.code !== 0) {
		throw new Error(
			`gh ${args.join(" ")} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`,
		);
	}
	const pulls = JSON.parse(r.stdout.trim() || "[]") as DependabotPull[];
	return [...pulls].sort((a, b) => a.number - b.number);
}

const RED = new Set([
	"FAILURE",
	"ERROR",
	"CANCELLED",
	"TIMED_OUT",
	"ACTION_REQUIRED",
	"STARTUP_FAILURE",
]);
const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

const RUNNING = new Set(["", "PENDING", "EXPECTED"]);

/**
 * Its checks in a word or two: red, running, green, none, or (a completed
 * check whose conclusion is none of those, such as STALE) "checks: stale".
 */
function checksOf(pull: DependabotPull): string {
	const checks = pull.statusCheckRollup ?? [];
	if (checks.length === 0) return "no checks";
	const results = checks.map((c) =>
		(c.conclusion || c.state || "").toUpperCase(),
	);
	if (results.some((r) => RED.has(r))) return "checks red";
	const running = checks.some(
		(c, i) =>
			(c.status !== undefined && c.status.toUpperCase() !== "COMPLETED") ||
			RUNNING.has(results[i] ?? ""),
	);
	if (running) return "checks running";
	const other = results.find((r) => !GREEN.has(r));
	return other === undefined
		? "checks green"
		: `checks: ${other.toLowerCase()}`;
}

/** Its state in a few words: checks, then draft, conflicting, behind master. */
export function dependabotState(pull: DependabotPull): string {
	const parts = [checksOf(pull)];
	if (pull.isDraft) parts.push("draft");
	if (pull.mergeable === "CONFLICTING" || pull.mergeStateStatus === "DIRTY") {
		parts.push("conflicting");
	} else if (pull.mergeStateStatus === "BEHIND") {
		parts.push("behind master");
	}
	return parts.join(", ");
}

/** Short relative age: 45m, 5h, 3d. */
export function ageOf(createdAt: string, now: Date): string {
	const ms = Math.max(0, now.getTime() - Date.parse(createdAt));
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

/** One line per PR: "#12 Bump x from 1 to 2 (3d, checks green, behind master)". */
function dependabotLines(pulls: DependabotPull[], now: Date): string[] {
	return pulls.map(
		(p) =>
			`#${p.number} ${p.title} (${ageOf(p.createdAt, now)}, ${dependabotState(p)})`,
	);
}

/**
 * Promote's check, before anything is dispatched: none open → undefined;
 * some open → throws listing them, unless `skip` (the reason given with
 * --skip-dependabot) says why, when it returns the run's `dependabot`
 * input: the numbers left open and that reason.
 */
export async function dependabotGate(
	io: Io,
	skip: string | undefined,
): Promise<string | undefined> {
	const pulls = await openDependabotPulls(io);
	if (pulls.length === 0) {
		if (skip !== undefined) {
			io.log("dependabot: none open (--skip-dependabot ignored)");
		}
		return undefined;
	}
	const lines = dependabotLines(pulls, io.now()).map((l) => `  ${l}`);
	if (skip === undefined) {
		throw new Error(
			[
				`${pulls.length} open Dependabot PR${pulls.length === 1 ? "" : "s"} on ${io.repo}:`,
				...lines,
				"See them through first (@dependabot rebase when behind or conflicting, CI green, pnpm release merge-ok <pr>, merge), then promote again.",
				'To promote with them open: --skip-dependabot "<why>".',
			].join("\n"),
		);
	}
	const numbers = pulls.map((p) => `#${p.number}`).join(", ");
	io.log(`dependabot: promoting with ${numbers} open: ${skip}`);
	for (const line of lines) io.log(line);
	// The run's summary is markdown: the reason shows as typed, never as
	// markup (a `<!--` that would hide the rest, a link, a heading).
	return `${numbers} left open: ${summaryText(skip)}`;
}

/**
 * Text that GitHub's markdown (a step summary) shows exactly as typed:
 * `&`, `<` and `>` as entities, every other ASCII punctuation mark
 * backslash-escaped, line breaks as spaces.
 */
export function summaryText(text: string): string {
	return text
		.replace(/\s+/g, " ")
		.replace(/[!"#$%'()*+,\-./:;=?@[\\\]^_`{|}~]/g, (c) => `\\${c}`)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

/** `pnpm release status`'s line(s); a failure reads as unknown, never as none. */
export async function dependabotStatus(io: Io): Promise<void> {
	try {
		const pulls = await openDependabotPulls(io);
		if (pulls.length === 0) {
			io.log("dependabot: no open PRs");
			return;
		}
		io.log(
			`dependabot: ${pulls.length} open (see them through before promoting)`,
		);
		for (const line of dependabotLines(pulls, io.now())) io.log(`  ${line}`);
	} catch (error) {
		io.log(`dependabot: unknown (${(error as Error).message})`);
	}
}

/** The --skip-dependabot value: a reason, never empty or another flag. */
export function skipReason(value: string | undefined): string {
	const why = value?.trim();
	if (!why || why.startsWith("-")) {
		throw new Error(
			'--skip-dependabot needs a reason: --skip-dependabot "<why>"',
		);
	}
	return why;
}
