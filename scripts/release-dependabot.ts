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
		/** CheckRun: workflowName + name, status + conclusion; StatusContext: context, state. */
		workflowName?: string;
		name?: string;
		context?: string;
		startedAt?: string;
		status?: string;
		conclusion?: string;
		state?: string;
	}[];
};

const FIELDS =
	"number,title,body,url,createdAt,isDraft,mergeStateStatus,mergeable,statusCheckRollup";

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null;
const isDate = (v: unknown) =>
	typeof v === "string" && !Number.isNaN(Date.parse(v));

const isPull = (v: unknown): v is DependabotPull =>
	isObject(v) &&
	typeof v.number === "number" &&
	typeof v.title === "string" &&
	isDate(v.createdAt);

/** The open PRs by Dependabot on io.repo, oldest first; throws when unread. */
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
	const pulls = JSON.parse(r.stdout) as unknown;
	if (!Array.isArray(pulls) || !pulls.every(isPull)) {
		throw new Error("GitHub's answer is not a list of PRs");
	}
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

type Check = NonNullable<DependabotPull["statusCheckRollup"]>[number];

/**
 * The newest run of each check: GitHub's rollup keeps the superseded ones (a
 * cancelled run next to the one that replaced it). A run with no start time
 * yet (absent, or year 1) is queued, so it is the newest.
 */
function newestChecks(checks: Check[]): Check[] {
	const started = (c: Check) => {
		const at = Date.parse(c.startedAt ?? "");
		return at > 0 ? at : Number.POSITIVE_INFINITY;
	};
	const newest = new Map<string, Check>();
	for (const [i, c] of checks.entries()) {
		const name = c.name ?? c.context;
		// One that can't be told apart by name is kept.
		const key =
			name === undefined ? `${i}` : JSON.stringify([c.workflowName, name]);
		const known = newest.get(key);
		if (!known || started(c) >= started(known)) newest.set(key, c);
	}
	return [...newest.values()];
}

/**
 * Its checks in a word or two: red, running, green, none, or (a completed
 * check whose conclusion is none of those, such as STALE) "checks: stale".
 */
function checksOf(pull: DependabotPull): string {
	const checks = newestChecks(pull.statusCheckRollup ?? []);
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

function isAlert(v: unknown): v is DependabotAlert {
	if (!isObject(v) || !isDate(v.created_at)) return false;
	const vulnerability = v.security_vulnerability;
	if (!isObject(vulnerability)) return false;
	const {
		package: pkg,
		severity,
		first_patched_version: fixed,
	} = vulnerability;
	return (
		isObject(pkg) &&
		typeof pkg.ecosystem === "string" &&
		typeof pkg.name === "string" &&
		typeof severity === "string" &&
		(fixed === null ||
			(isObject(fixed) && typeof fixed.identifier === "string"))
	);
}

/**
 * The open security alerts on io.repo (GitHub's view of master), every page;
 * throws when unread. None open is one empty page (`[[]]`), never no page.
 */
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
	if (
		!Array.isArray(pages) ||
		pages.length === 0 ||
		!pages.every(Array.isArray)
	) {
		throw new Error("GitHub's answer is not a list of alerts");
	}
	const alerts: unknown[] = pages.flat();
	if (!alerts.every(isAlert)) {
		throw new Error("GitHub's answer has an alert that can't be read");
	}
	return alerts;
}

const SEVERITIES = ["critical", "high", "medium", "low"];
const severityRank = (s: string) => {
	const i = SEVERITIES.indexOf(s);
	return i < 0 ? SEVERITIES.length : i;
};

/** Oldest version first; a pre-release (1.0.0-rc.1) before its release. */
function byVersion(a: string, b: string): number {
	const split = (v: string) => /^([^-+]*)(?:-([^+]*))?/.exec(v) ?? [];
	const compare = (x: string, y: string) =>
		x.localeCompare(y, "en", { numeric: true });
	const [, coreA = "", preA] = split(a);
	const [, coreB = "", preB] = split(b);
	const core = compare(coreA, coreB);
	if (core !== 0 || preA === preB) return core;
	if (preA === undefined) return 1;
	if (preB === undefined) return -1;
	return compare(preA, preB);
}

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
 * oldest alert's age. `pulls` null (unread): "PR unknown", never "no PR".
 */
function alertedPackages(
	alerts: DependabotAlert[],
	pulls: DependabotPull[] | null,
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
			const prs = (pulls ?? [])
				.filter((p) => updates(p, name))
				.map((p) => `PR #${p.number}`);
			const parts = [
				severity,
				...(group.length > 1 ? [`${group.length} alerts`] : []),
				fixedIn(group),
				ageOf(oldest, now),
				prs.join(", ") || (pulls ? "no PR" : "PR unknown"),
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

/** Both reads; one that failed is null, its message in `failed`. */
async function readBoth(io: Io) {
	const [pulls, alerts] = await Promise.allSettled([
		openDependabotPulls(io),
		openDependabotAlerts(io),
	]);
	const failure = (r: PromiseSettledResult<unknown>) =>
		r.status === "fulfilled"
			? null
			: r.reason instanceof Error
				? r.reason.message
				: String(r.reason);
	return {
		pulls: pulls.status === "fulfilled" ? pulls.value : null,
		alerts: alerts.status === "fulfilled" ? alerts.value : null,
		failed: { pulls: failure(pulls), alerts: failure(alerts) },
	};
}

/**
 * Promote's check, before anything is dispatched: no PR or alert open →
 * undefined; some open, or a failed read → throws listing them, unless
 * `skip` (the reason given with --skip-dependabot) says why to go on, when
 * it returns the run's `dependabot` input: the PRs and packages left open,
 * what is unknown because its read failed (never taken for none), and that
 * reason.
 */
export async function dependabotGate(
	io: Io,
	skip: string | undefined,
): Promise<string | undefined> {
	const read = await readBoth(io);
	const pulls = read.pulls ?? [];
	const packages = alertedPackages(read.alerts ?? [], read.pulls, io.now());
	const unknown = [
		...(read.pulls ? [] : ["Dependabot PRs"]),
		...(read.alerts ? [] : ["alerts"]),
	].map((what) => `${what} unknown (read failed)`);
	const failures = [
		...(read.failed.pulls ? [`Dependabot PRs: ${read.failed.pulls}`] : []),
		...(read.failed.alerts ? [`alerts: ${read.failed.alerts}`] : []),
	];
	if (unknown.length === 0 && pulls.length === 0 && packages.length === 0) {
		if (skip !== undefined) {
			io.log("dependabot: none open (--skip-dependabot ignored)");
		}
		return undefined;
	}
	const pullLines = dependabotLines(pulls, io.now()).map((l) => `  ${l}`);
	const alertLines = packages.map((p) => `  ${p.line}`);
	if (skip === undefined) {
		throw new Error(
			[
				...(failures.length > 0
					? [
							`Can't tell what Dependabot has open on ${io.repo}:`,
							...failures.map((f) => `  ${f}`),
						]
					: []),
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
				'To promote anyway: --skip-dependabot "<why>".',
			].join("\n"),
		);
	}
	const left = (names: string[]) => {
		const open = [
			...(pulls.length > 0
				? [pulls.map((p) => `#${p.number}`).join(", ")]
				: []),
			...(names.length > 0 ? [`alerts on ${names.join(", ")}`] : []),
		].join(" and ");
		return [...(open ? [`${open} left open`] : []), ...unknown].join("; ");
	};
	const names = packages.map((p) => p.name);
	io.log(`dependabot: promoting with ${left(names)}: ${skip}`);
	for (const line of [
		...failures.map((f) => `  ${f}`),
		...pullLines,
		...alertLines,
	]) {
		io.log(line);
	}
	// The run's summary is markdown: the reason and GitHub's package names
	// show as typed, never as markup (a `<!--` that would hide the rest, a
	// link, a heading).
	return `${left(names.map(summaryText))}: ${summaryText(skip)}`;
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
	const { pulls, alerts, failed } = await readBoth(io);
	if (!pulls) {
		io.log(`dependabot: unknown (${failed.pulls})`);
	} else if (pulls.length === 0) {
		io.log("dependabot: no open PRs");
	} else {
		io.log(
			`dependabot: ${count(pulls.length, "open PR")} (see them through before promoting)`,
		);
		for (const line of dependabotLines(pulls, io.now())) io.log(`  ${line}`);
	}
	if (!alerts) {
		io.log(`alerts:  unknown (${failed.alerts})`);
	} else if (alerts.length === 0) {
		io.log("alerts:  none open");
	} else {
		const packages = alertedPackages(alerts, pulls, io.now());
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
