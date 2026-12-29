// Dependabot before a release (CAR-611; docs/releasing.md, "How versions
// move", step 3): `pnpm release promote` refuses while a Dependabot PR or
// security alert is open, listing each, unless `--skip-dependabot "<why>"`
// says why they stay open (that reason, the PRs' numbers and the alerts'
// packages go into the promote run's summary). The alerts are read on their
// own because Dependabot can fail to open a PR for one. `pnpm release
// status` lists both. Reads only: nothing here comments on, rebases or
// merges a PR, or dismisses an alert.
// Io as a type only: release-lib.ts's promote imports this module.
import type { Io } from "./release-lib.js";

/** An open Dependabot PR, as `gh pr list --json` answers it. */
export type DependabotPull = {
	number: number;
	title: string;
	body?: string;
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
	"number,title,body,url,createdAt,isDraft,mergeStateStatus,mergeable,statusCheckRollup";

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
	const pulls = JSON.parse(r.stdout) as DependabotPull[];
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

/** An open Dependabot alert, as GitHub's REST API answers it (what is read). */
export type DependabotAlert = {
	number: number;
	created_at: string;
	security_vulnerability: {
		package: { ecosystem: string; name: string };
		severity: string;
		first_patched_version: { identifier: string } | null;
	};
};

/** The open security alerts on io.repo (GitHub's view of master), every page. */
async function openDependabotAlerts(io: Io): Promise<DependabotAlert[]> {
	const args = [
		"api",
		"--paginate",
		"--slurp",
		`repos/${io.repo}/dependabot/alerts?state=open&per_page=100`,
	];
	const r = await io.run("gh", args);
	if (r.code !== 0) {
		throw new Error(
			`gh ${args.join(" ")} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`,
		);
	}
	const pages = JSON.parse(r.stdout) as unknown;
	if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
		throw new Error("GitHub's Dependabot alerts are not a list");
	}
	return pages.flat() as DependabotAlert[];
}

const SEVERITIES = ["critical", "high", "medium", "low"];
const severityRank = (s: string) => {
	const i = SEVERITIES.indexOf(s);
	return i < 0 ? SEVERITIES.length : i;
};

const byVersion = (a: string, b: string) =>
	a.localeCompare(b, "en", { numeric: true });

/** What to update to: the highest fixed version of each major, oldest first. */
function fixedIn(alerts: DependabotAlert[]): string {
	const highest = new Map<string, string>();
	let unfixed = false;
	for (const a of alerts) {
		const v = a.security_vulnerability.first_patched_version?.identifier;
		if (!v) {
			unfixed = true;
			continue;
		}
		const major = v.split(".")[0] ?? v;
		const known = highest.get(major);
		if (known === undefined || byVersion(v, known) > 0) highest.set(major, v);
	}
	const versions = [...highest.values()].sort(byVersion);
	return [
		...(versions.length > 0 ? [`fixed in ${versions.join(" / ")}`] : []),
		...(unfixed ? ["no fix yet"] : []),
	].join(", ");
}

/**
 * Does Dependabot's PR update this package: its title ("Bump x from 1 to
 * 2"), or a group's body, a line per package ("Updates `x` from 1 to 2")?
 */
function updates(pull: DependabotPull, name: string): boolean {
	if (/^Bump (\S+) (?:from \S+ )?to /.exec(pull.title)?.[1] === name) {
		return true;
	}
	return [...(pull.body ?? "").matchAll(/^Updates `([^`]+)` from /gm)].some(
		(m) => m[1] === name,
	);
}

type AlertedPackage = { name: string; line: string };

/**
 * The alerts per package, the most severe first: "cross-spawn (critical, 3
 * alerts, fixed in 7.1.1, 28d, PR #375)", with the worst severity and the
 * oldest alert's age.
 */
function alertedPackages(
	alerts: DependabotAlert[],
	pulls: DependabotPull[],
	now: Date,
): AlertedPackage[] {
	const groups = new Map<string, DependabotAlert[]>();
	for (const a of alerts) {
		const { ecosystem, name } = a.security_vulnerability.package;
		const key = `${ecosystem} ${name}`;
		groups.set(key, [...(groups.get(key) ?? []), a]);
	}
	return [...groups.values()]
		.map((group) => {
			const name = group[0]?.security_vulnerability.package.name ?? "";
			const severity =
				group
					.map((a) => a.security_vulnerability.severity)
					.sort((a, b) => severityRank(a) - severityRank(b))[0] ?? "";
			const oldest = group.map((a) => a.created_at).sort()[0] ?? "";
			const prs = pulls
				.filter((p) => updates(p, name))
				.map((p) => `PR #${p.number}`);
			const parts = [
				severity,
				...(group.length > 1 ? [`${group.length} alerts`] : []),
				fixedIn(group),
				ageOf(oldest, now),
				prs.join(", ") || "no PR",
			];
			return { name, severity, line: `${name} (${parts.join(", ")})` };
		})
		.sort(
			(a, b) =>
				severityRank(a.severity) - severityRank(b.severity) ||
				a.name.localeCompare(b.name),
		);
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/**
 * Promote's check, before anything is dispatched: no PR or alert open →
 * undefined; some open → throws listing them, unless `skip` (the reason
 * given with --skip-dependabot) says why, when it returns the run's
 * `dependabot` input: the PRs and packages left open and that reason. A
 * failed read throws, whatever `skip` says: what stays open is unknown.
 */
export async function dependabotGate(
	io: Io,
	skip: string | undefined,
): Promise<string | undefined> {
	const [pulls, alerts] = await Promise.all([
		openDependabotPulls(io),
		openDependabotAlerts(io),
	]);
	if (pulls.length === 0 && alerts.length === 0) {
		if (skip !== undefined) {
			io.log("dependabot: none open (--skip-dependabot ignored)");
		}
		return undefined;
	}
	const pullLines = dependabotLines(pulls, io.now()).map((l) => `  ${l}`);
	const packages = alertedPackages(alerts, pulls, io.now());
	const alertLines = packages.map((p) => `  ${p.line}`);
	if (skip === undefined) {
		throw new Error(
			[
				...(pulls.length > 0
					? [
							`${count(pulls.length, "open Dependabot PR")} on ${io.repo}:`,
							...pullLines,
							"See them through first (@dependabot rebase when behind or conflicting, CI green, pnpm release merge-ok <pr>, merge), then promote again.",
						]
					: []),
				...(packages.length > 0
					? [
							`${count(packages.length, "package")} with open Dependabot security alerts on ${io.repo}:`,
							...alertLines,
							"Get their fixes onto master first (with no PR: update the package by hand, and look at why Dependabot opened none), then promote an RC that has them.",
						]
					: []),
				'To promote with them open: --skip-dependabot "<why>".',
			].join("\n"),
		);
	}
	const open = (names: string[]) =>
		[
			...(pulls.length > 0
				? [pulls.map((p) => `#${p.number}`).join(", ")]
				: []),
			...(names.length > 0 ? [`alerts on ${names.join(", ")}`] : []),
		].join(" and ");
	const names = packages.map((p) => p.name);
	io.log(`dependabot: promoting with ${open(names)} open: ${skip}`);
	for (const line of [...pullLines, ...alertLines]) io.log(line);
	// The run's summary is markdown: the reason and GitHub's package names
	// show as typed, never as markup (a `<!--` that would hide the rest, a
	// link, a heading).
	return `${open(names.map(summaryText))} left open: ${summaryText(skip)}`;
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

/**
 * `pnpm release status`'s lines: the open PRs, then the open alerts. A
 * failed read says unknown, never none, and doesn't hide the other.
 */
export async function dependabotStatus(io: Io): Promise<void> {
	const [pulls, alerts] = await Promise.allSettled([
		openDependabotPulls(io),
		openDependabotAlerts(io),
	]);
	const unknown = (reason: unknown) =>
		`unknown (${reason instanceof Error ? reason.message : reason})`;
	if (pulls.status === "rejected") {
		io.log(`dependabot: ${unknown(pulls.reason)}`);
	} else if (pulls.value.length === 0) {
		io.log("dependabot: no open PRs");
	} else {
		io.log(
			`dependabot: ${count(pulls.value.length, "open PR")} (see them through before promoting)`,
		);
		for (const line of dependabotLines(pulls.value, io.now())) {
			io.log(`  ${line}`);
		}
	}
	if (alerts.status === "rejected") {
		io.log(`alerts:  ${unknown(alerts.reason)}`);
	} else if (alerts.value.length === 0) {
		io.log("alerts:  none open");
	} else if (pulls.status === "rejected") {
		// Which PR updates a package is unknown: name none rather than "no PR".
		const packages = alertedPackages(alerts.value, [], io.now());
		io.log(
			`alerts:  open on ${packages.map((p) => p.name).join(", ")} (their PRs unknown)`,
		);
	} else {
		const packages = alertedPackages(alerts.value, pulls.value, io.now());
		io.log(
			`alerts:  open on ${count(packages.length, "package")} (get the fixes onto master before promoting)`,
		);
		for (const { line } of packages) io.log(`  ${line}`);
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
