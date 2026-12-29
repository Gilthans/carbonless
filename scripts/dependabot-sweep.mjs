#!/usr/bin/env node
// The daily Dependabot sweep (CAR-273; docs/agents/dependabot-sweep.md).
// This launcher holds the owner's GitHub login and does every GitHub read
// and write itself, by fixed rules (decide() below). An agent is started
// only to fix code locally, for a CI failure the update caused: in its own
// worktree, inside a bubblewrap sandbox that hides the machine's
// credentials, with no gh, no push and no network tools. The launcher then
// checks what the agent committed and pushes it, or comments why not.
// Text from PRs, changelogs, CI logs and the agent is data to it: it only
// ever posts fixed text, or agent text scrubbed and capped, via a file.
//
//   node scripts/dependabot-sweep.mjs [--dry-run] [--ref <git ref>]
//
//   --dry-run   read only: prints what it would do for each open Dependabot
//               PR (and the agent command), writes nothing anywhere.
//   --ref <r>   read the agent instructions from <r> (the timer passes
//               origin/master) instead of the working tree.
// Environment:
//   CRB_SWEEP_PRS      "201 202": these PRs instead of gh's list (--dry-run
//                      only).
//   CRB_SWEEP_AGENT    "on" lets a local fix agent try CI failures the update
//                      caused (default off: they get an owner comment).
//   CRB_SWEEP_TIMEOUT  the agent's time budget, as timeout(1) takes it
//                      (default 90m).
//   XDG_STATE_HOME     state and logs in $XDG_STATE_HOME/carbonless/
//                      dependabot-sweep/ (default ~/.local/state/...).
// No dependencies but Node's, so the timer can run it from `git show`.
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const BOT = "dependabot[bot]";
export const TRAILER = "Dependabot-Sweep";
/** Changes the sweep never merges nor lets the agent make. */
export const PROTECTED = [/^\.github\//, /^scripts\/release/];
/** What the agent may not change (on top of PROTECTED). */
export const AGENT_FORBIDDEN = [
	...PROTECTED,
	/^package\.json$/,
	/^pnpm-lock\.yaml$/,
	/^pnpm-workspace\.yaml$/,
	/^\.npmrc$/,
	/^\.pnpmfile/,
	/^\.gitattributes$/,
	/^\.gitmodules$/,
	/(^|\/)\.claude\//,
	/^\.nvmrc$/,
];
const BRANCH_RE = /^dependabot\/[A-Za-z0-9._/@+-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/;
export const COMMENT_MAX = 1500;

// --- Pure rules (unit-tested in dependabot-sweep.test.ts) -----------------

/** The paths among `files` that match one of `patterns`. */
export function matching(files, patterns = PROTECTED) {
	return files.filter((f) => patterns.some((p) => p.test(f)));
}

/** [major, minor] of a version or range like "^3.4.16", else null. */
export function versionOf(range) {
	const m = /(\d+)(?:\.(\d+))?/.exec(String(range ?? ""));
	return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

/** A breaking bump: the major grows, or the minor of a 0.x. */
export function isBreaking(from, to) {
	const a = versionOf(from);
	const b = versionOf(to);
	if (!a || !b) return true; // unreadable: let the owner look
	if (b[0] !== a[0]) return true; // up or down: a different major
	return a[0] === 0 && b[1] !== a[1];
}

const DEP_SECTIONS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
];

/**
 * Dependency changes that need the owner (any section, dev tools too): a
 * breaking bump (a new major, or a new minor of a 0.x), or a new entry.
 */
export function breakingBumps(basePkg, headPkg) {
	const out = [];
	for (const section of DEP_SECTIONS) {
		const base = basePkg?.[section] ?? {};
		const head = headPkg?.[section] ?? {};
		for (const [name, to] of Object.entries(head)) {
			const from = base[name];
			if (from === undefined) out.push({ name, from: null, to, kind: "added" });
			else if (from !== to && isBreaking(from, to))
				out.push({ name, from, to, kind: "major" });
		}
	}
	return out;
}

/**
 * The packages a Dependabot PR says it updates: its title's, and the
 * `dependency-name:` entries of its commits' metadata.
 */
export function dependabotNames(title, messages = []) {
	const names = new Set();
	const t = bumpFromTitle(title);
	if (t) names.add(t.name);
	for (const m of messages)
		for (const x of String(m ?? "").matchAll(
			/^[\s-]*dependency-name:\s*["']?([^\s"']+)/gm,
		))
			names.add(x[1]);
	return [...names];
}

/** Did Dependabot's own metadata call this a major update? */
export const metadataMajor = (messages = []) =>
	messages.some((m) => /update-type:\s*version-update:semver-major/.test(m));

/**
 * What Dependabot's own commit metadata (the YAML block after
 * `updated-dependencies:`) says: the packages it updates (one it removes
 * has no version there), and whether it is a grouped update.
 */
export function updatedDependencies(messages = []) {
	const names = [];
	let grouped = false;
	for (const m of messages) {
		const block = String(m ?? "").split(/^updated-dependencies:[ \t]*$/m)[1];
		if (block === undefined) continue;
		for (const line of block.split(/^\.\.\.[ \t]*$/m)[0].split("\n")) {
			const [, key, value] =
				/^[\s-]*(dependency-[a-z]+):\s*["']?([^\s"']+)/.exec(line) ?? [];
			if (key === "dependency-name") names.push(value);
			else if (key === "dependency-group") grouped = true;
		}
	}
	return { names, grouped };
}

/**
 * Is a Dependabot PR a security update (the only kind the owner approved
 * merging, 2026-11-23) or a routine version update? "security" only when
 * it isn't grouped (.github/dependabot.yml groups every version update,
 * and no security update) and, for an open alert of a package its commit
 * metadata names, its head's lockfile has fewer versions in the alert's
 * range than its merge-base's (`headLock`, `baseLock`: lockedVersions()).
 * So a parent's bump that removes the vulnerable package counts, and a
 * bump of an already safe copy doesn't. Anything else is "routine";
 * "unknown" when the alerts or a lockfile it depends on couldn't be read
 * (null).
 */
export function updateKind({ title, messages, alerts, baseLock, headLock }) {
	const { names, grouped } = updatedDependencies(messages);
	if (grouped || /\bthe \S+ group\b/.test(String(title ?? "")))
		return "routine";
	if (!alerts) return "unknown";
	// A range we can't read proves nothing here.
	const named = alerts.filter(
		(a) => names.includes(a.package) && rangeParts(a.range),
	);
	if (named.length === 0) return "routine";
	if (!baseLock || !headLock) return "unknown";
	return named.some(
		(a) => vulnerableIn(headLock, a).length < vulnerableIn(baseLock, a).length,
	)
		? "security"
		: "routine";
}

const LOCK_HOST = "registry.npmjs.org";
const stable = (v) =>
	Array.isArray(v)
		? v.map(stable)
		: v && typeof v === "object"
			? Object.fromEntries(
					Object.keys(v)
						.sort()
						.map((k) => [k, stable(v[k])]),
				)
			: v;

/**
 * Why a Dependabot PR isn't a plain manifest update, or []: it may change
 * only package.json and pnpm-lock.yaml; package.json only in the versions
 * of the packages it names; and every source the lockfile gains must be
 * the npm registry (no git, file, link or other hosts).
 */
export function manifestProblems({
	files,
	basePkg,
	headPkg,
	names,
	addedLockLines,
}) {
	const problems = [];
	const other = (files ?? []).filter(
		(f) => f !== "package.json" && f !== "pnpm-lock.yaml",
	);
	if (other.length > 0)
		problems.push(
			`it changes more than package.json and pnpm-lock.yaml (${other.join(", ")})`,
		);
	if ((names ?? []).length === 0)
		problems.push("it names no dependency it updates");
	const PLAIN = /^[~^]?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
	const prefix = (v) => (/^[~^]/.test(v) ? v[0] : "");
	for (const section of DEP_SECTIONS)
		for (const n of names ?? []) {
			const to = headPkg?.[section]?.[n];
			if (to === undefined) continue;
			const from = basePkg?.[section]?.[n];
			if (typeof to !== "string" || !PLAIN.test(to))
				problems.push(`${n} in ${section} isn't a plain version`);
			else if (typeof from === "string" && prefix(from) !== prefix(to))
				problems.push(`${n} in ${section} changes its range prefix`);
		}
	if ((files ?? []).includes("package.json")) {
		const blank = (pkg) => {
			const copy = JSON.parse(JSON.stringify(pkg ?? {}));
			for (const section of DEP_SECTIONS)
				for (const n of names ?? [])
					if (copy[section] && n in copy[section]) copy[section][n] = "*";
			return JSON.stringify(stable(copy));
		};
		if (!basePkg || !headPkg || blank(basePkg) !== blank(headPkg))
			problems.push(
				`its package.json changes more than the version of ${(names ?? []).join(", ") || "its dependency"}`,
			);
	}
	const bad = new Set();
	for (const line of addedLockLines ?? []) {
		for (const u of line.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s'",}]+/gi)) {
			let host = "";
			try {
				host = new URL(u[0]).host;
			} catch {}
			if (host !== LOCK_HOST || !u[0].startsWith("https://")) bad.add(u[0]);
		}
		if (
			/(git\+|github:|gitlab:|bitbucket:|file:|link:|npm:|workspace:|catalog:|patch:)/.test(
				line,
			) ||
			/(^|[\s{,])(repo|commit|directory|path):/.test(line)
		)
			bad.add(line.trim().slice(0, 80));
	}
	if (bad.size > 0)
		problems.push(
			`its lockfile adds sources other than ${LOCK_HOST} (${[...bad].slice(0, 3).join("; ")})`,
		);
	return problems;
}

/** "Bump X from A to B" (Dependabot's title), else null. */
export function bumpFromTitle(title) {
	const m = /^Bump (\S+) from (\S+) to (\S+?)(?: in .*)?$/.exec(
		String(title ?? "").trim(),
	);
	return m ? { name: m[1], from: m[2], to: m[3] } : null;
}

export const NONE_NOTE = "Release note: none (dependency update)";
const SWEEP_FIXED_NOTE =
	/^Release note \(fixed\): Updated [A-Za-z0-9@/._-]+ to [0-9A-Za-z.+-]+, which closes security advisor(y|ies) GHSA(-[0-9a-z]{4}){3}(, GHSA(-[0-9a-z]{4}){3})*$/;
/**
 * The Chrome extension's line (CAR-370), for an update that changes
 * extension/ beyond its tests and release files.
 */
export const EXTENSION_NONE_NOTE =
	"Release note (extension): none (dependency update)";
/** Is this exactly a note line the sweep writes? */
export const isSweepNote = (line) =>
	line === NONE_NOTE ||
	line === EXTENSION_NONE_NOTE ||
	SWEEP_FIXED_NOTE.test(line);

/**
 * Does a PR changing `files` need the extension's decision? The rule of
 * scripts/release-notes.ts's notesNeeded (the release-note check), which
 * this file can't import (it runs under plain node); a test holds the two
 * to the same answers.
 */
export function needsExtensionNote(files) {
	const ext = (f) => f.startsWith("extension/");
	const counts = (f) => {
		const rest = f.slice("extension/".length);
		return !(
			rest.startsWith("e2e/") ||
			rest.startsWith("release-notes/") ||
			rest === "CHANGELOG.md" ||
			/\.test\.tsx?$/.test(rest)
		);
	};
	const list = files ?? [];
	const crb = list.length === 0 || list.some((f) => !ext(f));
	return list.some((f) => ext(f) && counts(f)) || !crb;
}

/**
 * The lines of `note` (one per line) the description lacks. crb's line
 * counts as present when any crb line the sweep writes is there (none, or
 * a security fix written earlier); the extension's only as itself.
 */
export function missingNoteLines(body, note) {
	const lines = String(body ?? "")
		.split("\n")
		.map((l) => l.trim());
	const crbThere = lines.some(
		(l) => l !== EXTENSION_NONE_NOTE && isSweepNote(l),
	);
	return String(note ?? NONE_NOTE)
		.split("\n")
		.filter(
			(l) => !lines.includes(l) && (l === EXTENSION_NONE_NOTE || !crbThere),
		);
}

/**
 * Lines of the description that mention "Release note" anywhere (quoted,
 * folded or inside markup alike: the description isn't parsed as HTML)
 * and aren't exactly a line the sweep writes. Before merging, any of
 * these is the owner's call. ("Release notes", Dependabot's heading for
 * upstream changelogs, doesn't count.)
 */
export function otherNoteLines(body) {
	return String(body ?? "")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => /release note\b/i.test(l) && !isSweepNote(l));
}

/**
 * The sandbox revision whose review allows the local fix agent. Empty
 * until the sandbox work passes review: until then CRB_SWEEP_AGENT=on is
 * refused.
 */
export const AGENT_ACK = "";
/** Is the local fix agent on, by the environment and the guard? */
export function agentEnabledFrom(env) {
	if (env.CRB_SWEEP_AGENT !== "on") return { on: false };
	if (!AGENT_ACK || env.CRB_SWEEP_AGENT_ACK !== AGENT_ACK)
		return {
			on: false,
			refused: AGENT_ACK
				? `CRB_SWEEP_AGENT=on needs CRB_SWEEP_AGENT_ACK=${AGENT_ACK}; the agent stays off`
				: "CRB_SWEEP_AGENT=on refused: no reviewed sandbox revision yet; the agent stays off",
		};
	return { on: true };
}

/**
 * Does the description already carry the sweep's note lines (exactly, each
 * on a line of its own)? Any other note line, wherever it is, is left to
 * the owner before merging (otherNoteLines).
 */
export function hasReleaseNote(body, note) {
	return missingNoteLines(body, note).length === 0;
}

/** Compares two versions by semver's precedence. */
const cmpVersion = (a, b) => {
	const parse = (v) => {
		const [, core, pre] = /^([^+-]*)(?:-([^+]*))?/.exec(String(v));
		return {
			core: core.split(".").map((n) => Number.parseInt(n, 10) || 0),
			pre: pre?.split("."),
		};
	};
	const pa = parse(a);
	const pb = parse(b);
	for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
		const d = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
		if (d) return d;
	}
	// A prerelease comes before its release.
	if (!pa.pre || !pb.pre) return (pa.pre ? 0 : 1) - (pb.pre ? 0 : 1);
	for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
		const x = pa.pre[i];
		const y = pb.pre[i];
		if (x === y) continue;
		if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
		const nx = /^\d+$/.test(x);
		const ny = /^\d+$/.test(y);
		if (nx && ny) {
			const d = Number(x) - Number(y);
			if (d) return d;
		} else if (nx !== ny) return nx ? -1 : 1;
		else return x < y ? -1 : 1;
	}
	return 0;
};

/** The versions pnpm-lock.yaml locks, by package; null when unreadable. */
export function lockedVersions(lock) {
	const section = /^packages:\n([\s\S]*?)(?=^\S|(?![\s\S]))/m.exec(
		String(lock ?? ""),
	);
	if (!section) return null;
	const out = new Map();
	for (const m of section[1].matchAll(
		/^ {2}'?((?:@[^/@\s']+\/)?[^/@\s']+)@([^\s:'(]+)[^\n]*:/gm,
	))
		out.set(m[1], [...(out.get(m[1]) ?? []), m[2]]);
	return out;
}

/** An advisory's range (">= 1.0.0, < 1.2.3") as [operator, version]s, or null. */
function rangeParts(range) {
	const parts = String(range ?? "")
		.split(",")
		.map((p) => /^\s*(>=|<=|>|<|=)\s*(\S+)\s*$/.exec(p)?.slice(1));
	return parts.every(Boolean) ? parts : null;
}

/** Is `version` in an advisory's vulnerable range? */
export function inVulnerableRange(version, range) {
	const parts = rangeParts(range);
	// A range we can't read: vulnerable, so the alert is still reported.
	if (!parts) return true;
	return parts.every(([op, v]) => {
		const d = cmpVersion(version, v);
		if (op === "=") return d === 0;
		if (op[0] === ">") return op === ">=" ? d >= 0 : d > 0;
		return op === "<=" ? d <= 0 : d < 0;
	});
}

/** The versions of an alert's package a lockfile locks in its range. */
const vulnerableIn = (lock, alert) =>
	(lock?.get(alert.package) ?? []).filter((v) =>
		inVulnerableRange(v, alert.range),
	);

/** The open Dependabot alerts, or why they couldn't be read. */
export function readAlerts(read) {
	try {
		const pages = read([
			"api",
			"--paginate",
			"--slurp",
			"repos/{owner}/{repo}/dependabot/alerts?state=open&per_page=100",
		]);
		if (!Array.isArray(pages) || !pages.every(Array.isArray))
			throw new Error("not a list of alerts");
		return {
			alerts: pages.flat().map((a) => ({
				number: a.number,
				package: a.dependency?.package?.name,
				ghsa: a.security_advisory?.ghsa_id,
				patched: a.security_vulnerability?.first_patched_version?.identifier,
				range: a.security_vulnerability?.vulnerable_version_range,
				severity: a.security_vulnerability?.severity,
				locked: a.dependency?.version_requirement,
				createdAt: a.created_at,
			})),
		};
	} catch (e) {
		return { alerts: null, error: String(e?.message ?? e) };
	}
}

/** Text from GitHub made fit for one log line. */
const logText = (v, max = 100) =>
	String(v ?? "")
		.replace(/[^A-Za-z0-9 @/._+~^<>=:,;()'"|{}?&-]/g, "")
		.slice(0, max) || "unknown";

/**
 * The log lines about open alerts: one for each that no open Dependabot PR
 * fixes (its update job failed, which GitHub shows only in the Actions
 * list; CAR-616). A PR fixes an alert when its merge-base's lockfile locks
 * a version in the vulnerable range and its head's locks none (a head that
 * merely forked before master got the package fixes nothing). `masterLock`
 * and the PRs' `base` and `head` are lockedVersions(), null when
 * unreadable: a PR's then makes the line say so, and the alert is still
 * listed.
 */
export function alertReport({ alerts, error, masterLock, prs, now }) {
	if (!alerts)
		return [
			`alerts without a PR: unknown, FAILED to read the open alerts (${logText(error, 300)})`,
		];
	if (alerts.length === 0) return ["alerts without a PR: none (no open alert)"];
	const lines = [];
	for (const a of alerts) {
		const onMaster = masterLock?.get(a.package) ?? [];
		const locked = vulnerableIn(masterLock, a);
		const fixed = onMaster.length > 0 && locked.length === 0;
		if (
			!fixed &&
			prs.some(
				(p) =>
					p.base &&
					p.head &&
					vulnerableIn(p.base, a).length > 0 &&
					vulnerableIn(p.head, a).length === 0,
			)
		)
			continue;
		const unread = fixed ? [] : prs.filter((p) => !p.base || !p.head);
		const days = Math.floor((now - Date.parse(a.createdAt)) / 86_400_000);
		lines.push(
			[
				`alert #${logText(a.number)} ${fixed ? "is already fixed on master" : "has no PR"}: ${logText(a.package)}`,
				`locked ${logText((fixed ? onMaster : locked).join(", ") || a.locked)}`,
				`fixed in ${a.patched ? logText(a.patched) : "no version yet"}`,
				logText(a.severity),
				Number.isFinite(days) ? `open ${days}d` : "age unknown",
				...(unread.length > 0
					? [
							`unknown whether ${unread.map((p) => `#${p.number}`).join(", ")} fixes it (lockfile not read)`,
						]
					: []),
			].join(" | "),
		);
	}
	return lines.length > 0
		? lines
		: [
				`alerts without a PR: none (an open PR fixes each of the ${alerts.length} open)`,
			];
}

/**
 * The release note line. A bump that closes open Dependabot alerts
 * (same package, first patched version reached) gets a `fixed` note built
 * only from the advisories' ids; anything else is `none`. When the PR's
 * `files` change the Chrome extension (needsExtensionNote), a second line:
 * the extension's none (CAR-370).
 */
export function releaseNote(bump, alerts, files) {
	const crb = crbNote(bump, alerts);
	return files && needsExtensionNote(files)
		? `${crb}\n${EXTENSION_NONE_NOTE}`
		: crb;
}

/** crb's line of releaseNote. */
function crbNote(bump, alerts) {
	const ids = bump
		? [
				...new Set(
					(alerts ?? [])
						.filter(
							(a) =>
								a.package === bump.name &&
								a.patched &&
								cmpVersion(bump.to, a.patched) >= 0 &&
								/^GHSA(-[0-9a-z]{4}){3}$/.test(a.ghsa),
						)
						.map((a) => a.ghsa),
				),
			].sort()
		: [];
	if (ids.length === 0) return NONE_NOTE;
	const name = bump.name.replace(/[^A-Za-z0-9@/._-]/g, "");
	const to = bump.to.replace(/[^0-9A-Za-z.+-]/g, "");
	return `Release note (fixed): Updated ${name} to ${to}, which closes security ${ids.length === 1 ? "advisory" : "advisories"} ${ids.join(", ")}`;
}

/**
 * How a failed CI job failed, from its first failed step: "test" (a test
 * step: worth one rerun, it may be a flake), "infra" (no step failed:
 * the runner) or "build" (install, lint, typecheck, build, pack: the
 * update's fault until shown otherwise).
 */
export function classifyJob(job) {
	const step = (job?.steps ?? []).find((s) => s.conclusion === "failure");
	if (!step) return "infra";
	const n = step.name ?? "";
	if (/install|lint|typecheck|build|pack|biome|tsc/i.test(n)) return "build";
	if (/\b(test|tests|vitest|playwright|e2e|shard)\b/i.test(n)) return "test";
	return "build";
}

const ok = (b) => b === "pass" || b === "skipping";
/** How long a rebase asked for missing code scanning may take before the owner hears. */
export const SCAN_REBASE_WAIT_MS = 6 * 60 * 60 * 1000;
/** The ruleset's text when a merge waits for code scanning results. */
export const SCAN_WAITING = /Code scanning is waiting for results/i;

/** How long after its workflow ran a missing code scanning result may still appear. */
export const SCAN_UPLOAD_GRACE_MS = 60 * 60 * 1000;

/**
 * Is a workflow named after one of the missing tools (CodeQL's is
 * "CodeQL") still running on the head, or done within the grace period?
 */
export function scanWorkflowBusy(tools, runs, now) {
	return (runs ?? []).some(
		(r) =>
			(tools ?? []).includes(r.name) &&
			(r.status !== "completed" ||
				now - Date.parse(r.updatedAt) < SCAN_UPLOAD_GRACE_MS),
	);
}

/**
 * The error for a failed command: its message ends with the output's last
 * lines; `output` keeps all of it (gh may append hints after the error).
 */
export function runError(cmd, args, r) {
	const text = `${r.stderr ?? ""}${r.stdout ?? ""}`;
	const e = new Error(
		`${cmd} ${args.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout || "").trim().split("\n").slice(-5).join(" | ")}`,
	);
	e.output = text;
	return e;
}

/**
 * state.json after asking Dependabot to rebase. The two asks are tracked
 * apart: one for missing code scanning results (per PR) mustn't make a
 * later BEHIND or DIRTY state of the same head wait on it.
 */
export function recordRebase(state, n, sha, action, at) {
	return action.scan
		? {
				...state,
				scanRebaseAsked: { ...state.scanRebaseAsked, [String(n)]: { sha, at } },
			}
		: { ...state, rebaseAsked: { ...state.rebaseAsked, [sha]: at } };
}

/** Was this merge error the ruleset waiting for code scanning results? */
export const isScanRefusal = (e) =>
	SCAN_WAITING.test(`${e?.message ?? ""}\n${e?.output ?? ""}`);

/**
 * The required code scanning tools (from master's rules) that have no
 * completed analysis on the head commit: GitHub posts one check run per
 * tool, named after it, from its code scanning app.
 */
export function missingScans(tools, checkRuns) {
	return (tools ?? []).filter(
		(t) =>
			!(checkRuns ?? []).some(
				(r) =>
					r.name === t &&
					r.app === "github-advanced-security" &&
					r.status === "completed",
			),
	);
}

/**
 * What to do with one PR, from facts the launcher gathered. Pure.
 * Returns { type, reason, key? , ... } where type is one of:
 *   skip      not the sweep's to touch
 *   owner     comment once (key) for the owner and leave it
 *   rebase    comment `@dependabot rebase` (`scan`: for missing code
 *             scanning results, tracked per PR)
 *   wait      nothing now; a later run looks again
 *   add-note  add `note` to the description
 *   refresh-note  run merge-ok, which reruns a stale release-note check
 *   rerun     `gh run rerun <id> --failed` for `runIds`
 *   agent     hand `failure` to the agent
 *   merge     merge-ok, then merge at `sha`
 */
export function decide(f) {
	const { pr } = f;
	const sha = pr.headRefOid;
	if (pr.author !== BOT && pr.author !== "app/dependabot")
		return { type: "skip", reason: `author ${pr.author} is not Dependabot` };
	if (pr.state && pr.state !== "OPEN")
		return { type: "skip", reason: "not open" };
	if (pr.isDraft) return { type: "skip", reason: "draft" };
	if (!SHA_RE.test(sha ?? ""))
		return { type: "wait", reason: "no head commit" };
	if (pr.baseRefName && pr.baseRefName !== "master")
		return { type: "skip", reason: `targets ${pr.baseRefName}, not master` };
	if (!BRANCH_RE.test(pr.headRefName ?? ""))
		return {
			type: "owner",
			key: `branch:${sha}`,
			comment: "its branch isn't a dependabot/ branch.",
			reason: `its branch \`${pr.headRefName}\` isn't a dependabot/ branch`,
		};
	const sweep = new Set(f.sweepShas ?? []);
	const foreign = (f.commits ?? []).filter(
		(c) =>
			!sweep.has(c.sha) &&
			!(c.author === BOT && c.committer === "web-flow" && c.verified),
	);
	if (foreign.length > 0 || (f.commits ?? []).length === 0)
		return {
			type: "owner",
			key: `commits:${sha}`,
			comment: `it has ${foreign.length || "no"} commit(s) by neither Dependabot nor the sweep, so it isn't merged automatically.`,
			reason: `it has commits by neither Dependabot nor the sweep (${foreign.map((c) => c.sha.slice(0, 7)).join(", ") || "none listed"}), so it isn't merged automatically`,
		};
	const sweepShas = (f.commits ?? []).filter((c) => sweep.has(c.sha));
	if (sweepShas.length > 0)
		return {
			type: "owner",
			key: `sweep-fix:${sha}`,
			comment: `the sweep pushed a fix at ${sweepShas[sweepShas.length - 1].sha.slice(0, 7)}; review and merge it.`,
			reason: `the sweep pushed a fix at ${sweepShas[sweepShas.length - 1].sha.slice(0, 7)}; review and merge it`,
		};
	// The owner's standing approval covers security updates only (CAR-616).
	if (f.update === "unknown")
		return {
			type: "wait",
			reason:
				"the open alerts or its lockfile could not be read, so it can't be told from a routine version update",
		};
	if (f.update !== "security")
		return {
			type: "owner",
			key: "routine", // once per PR: Dependabot rebases these often
			comment:
				"it isn't known to be a security update, and routine version updates merge only on the owner's word.",
			reason: "a routine version update: the owner merges it",
		};
	const prot = matching(pr.files ?? []);
	if (prot.length > 0)
		return {
			type: "owner",
			key: `protected:${sha}`,
			comment: `it changes ${prot.length} file(s) under .github/ or scripts/release*, which only the owner merges.`,
			reason: `it changes ${prot.map((p) => `\`${p}\``).join(", ")} (workflows or release scripts), which only the owner merges`,
		};
	if ((f.manifestProblems ?? []).length > 0)
		return {
			type: "owner",
			key: `manifest:${sha}`,
			comment: `it isn't a plain dependency update (${f.manifestProblems.length} problem(s), listed in the sweep's local log).`,
			reason: `it isn't a plain dependency update: ${f.manifestProblems.join("; ")}`,
		};
	if ((f.breaking ?? []).length > 0)
		return {
			type: "owner",
			key: `major:${sha}`,
			comment: `it is a breaking update of ${f.breaking.length} dependenc${f.breaking.length === 1 ? "y" : "ies"} (a new major, or a new entry), which needs the owner's look.`,
			reason: `it is a breaking update (${f.breaking.map((b) => (b.kind === "added" ? `new: ${b.name}` : `${b.name} ${b.from ?? ""} → ${b.to ?? ""}`.trim())).join(", ")}), which needs the owner's look`,
		};
	if (
		pr.mergeStateStatus === "BEHIND" ||
		pr.mergeStateStatus === "DIRTY" ||
		pr.mergeable === "CONFLICTING"
	) {
		if (f.rebaseAsked)
			return { type: "wait", reason: "rebase asked; waiting for Dependabot" };
		return { type: "rebase", reason: `${pr.mergeStateStatus}/${pr.mergeable}` };
	}
	if (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN")
		return { type: "wait", reason: "GitHub is still computing mergeability" };
	if (!hasReleaseNote(pr.body, f.note))
		return {
			type: "add-note",
			// Only what's missing: a second crb none would read as "none
			// more than once" to the release-note check.
			note: missingNoteLines(pr.body, f.note).join("\n"),
			reason: "no release note",
		};

	const checks = f.checks ?? [];
	if (checks.length === 0) return { type: "wait", reason: "no checks yet" };
	if (checks.some((c) => c.bucket === "pending"))
		return { type: "wait", reason: "checks running" };
	const failed = checks.filter((c) => !ok(c.bucket));
	if (failed.some((c) => c.name === "release-gate"))
		return {
			type: "owner",
			key: `release-gate:${sha}`,
			comment:
				"the release-gate check fails (master is frozen for a release, or the gate is broken); it waits.",
			reason:
				"the release-gate check fails (master is frozen for a release, or the gate is broken); it waits",
		};
	const rest = failed.filter((c) => c.name !== "release-note");
	if (failed.length > 0 && rest.length === 0)
		return { type: "refresh-note", reason: "release-note check is stale" };
	if (rest.length > 0) {
		const reruns = new Set();
		for (const c of rest) {
			const m = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(c.link ?? "");
			if (!m)
				return {
					type: "owner",
					key: `check:${sha}`,
					comment: "a check that isn't a GitHub Actions job failed.",
					reason: `the \`${c.name}\` check failed and isn't a GitHub Actions job the sweep can read`,
				};
			const run = f.runs?.[m[1]];
			if (!run || run.headSha !== sha || run.headBranch !== pr.headRefName)
				return { type: "wait", reason: `run ${m[1]} isn't for this head` };
			const job = (run.jobs ?? []).find((j) => String(j.id) === m[2]);
			const kind = classifyJob(job);
			if (kind === "build" || run.attempt >= 2) {
				if (!f.agentEnabled)
					return {
						type: "owner",
						key: `ci:${sha}`,
						comment: `a job of run ${m[1]} fails in a ${kind === "build" ? "build, lint or typecheck" : "test"} step${run.attempt >= 2 ? ", again after a rerun" : ""}; the update probably broke it and needs a fix by hand.`,
						reason: `\`${c.name}\` fails in a ${kind === "build" ? "build, lint or typecheck" : "test"} step${run.attempt >= 2 ? ", again after a rerun" : ""}; the update probably broke it and needs a fix by hand`,
					};
				if (f.agentTried)
					return {
						type: "owner",
						key: `agent:${sha}`,
						comment: `a job of run ${m[1]} still fails after the sweep's fix attempt on this commit.`,
						reason: `\`${c.name}\` still fails after the sweep's fix attempt on this commit`,
					};
				return {
					type: "agent",
					reason: `${c.name}: ${kind}${run.attempt >= 2 ? " (failed again on rerun)" : ""}`,
					failure: { check: c.name, runId: m[1], jobId: m[2], kind },
				};
			}
			reruns.add(m[1]);
		}
		return {
			type: "rerun",
			runIds: [...reruns],
			reason: `${rest.map((c) => c.name).join(", ")} failed in a test or runner step`,
		};
	}
	const missing = (f.required ?? []).filter(
		(n) => !checks.some((c) => c.name === n && ok(c.bucket)),
	);
	if (missing.length > 0)
		return {
			type: "wait",
			reason: `required checks missing: ${missing.join(", ")}`,
		};
	if ((f.required ?? []).length === 0)
		return { type: "wait", reason: "no required checks reported" };
	// Code scanning (a ruleset rule, not a status check): a head the
	// required tools never analyzed (opened before their workflow existed)
	// can't merge. A rebase makes the workflow run; ask for one, once per PR.
	const scans = f.scansMissing ?? [];
	if (scans.length > 0) {
		const asked = f.scanRebase;
		const what = `no ${scans.join(", ")} results for its head`;
		// Its workflow ran on this head just now (or still runs): the result
		// may be on its way to the head's check runs.
		if (scanWorkflowBusy(scans, f.scanWorkflowRuns, f.now ?? 0))
			return {
				type: "wait",
				reason: `${what} yet; its workflow ran on it within the hour`,
			};
		if (!asked)
			return {
				type: "rebase",
				scan: true,
				reason: `${what}; a rebase runs it`,
			};
		if (asked.sha === sha) {
			if ((f.now ?? 0) - Date.parse(asked.at) < SCAN_REBASE_WAIT_MS)
				return {
					type: "wait",
					reason: `${what}; rebase asked, waiting for Dependabot`,
				};
			return {
				type: "owner",
				key: `scan-norebase:${sha}`,
				comment:
					"code scanning has no results for its head commit, and Dependabot didn't rebase it when the sweep asked; recreate it, or merge by hand once code scanning has run.",
				reason: `${what}, and Dependabot didn't rebase it when asked (${asked.at})`,
			};
		}
		return {
			type: "owner",
			key: `scan:${sha}`,
			comment:
				"code scanning still has no results for its head commit after a rebase, so the code scanning rule blocks the merge; check the CodeQL workflow, then merge by hand.",
			reason: `${what}, even after the rebase the sweep asked for`,
		};
	}
	const others = otherNoteLines(pr.body);
	if (others.length > 0)
		return {
			type: "owner",
			key: `note-lines:${sha}`,
			comment:
				"its description has a Release note line the sweep didn't write (maybe in upstream text); check which note applies, then merge by hand.",
			reason: `other Release note lines: ${others.length}`,
		};
	return { type: "merge", sha, reason: "all checks green" };
}

/**
 * Agent text made fit to post publicly: links, issue references, tokens,
 * addresses, emails and absolute paths dropped, then only plain characters
 * kept (no markdown, HTML, @-mentions or backticks), capped. Post it inside
 * codeBlock().
 */
export function scrub(text, max = COMMENT_MAX) {
	let s = String(text ?? "")
		.replace(/\r/g, "")
		.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link]")
		.replace(/\bwww\.\S+/gi, "[link]")
		.replace(
			/\b(gh[opsur]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-ant-[A-Za-z0-9_-]{10,}|lin_(api|oauth)_[A-Za-z0-9]{10,}|npm_[A-Za-z0-9]{20,}|xox[abp]-[A-Za-z0-9-]{10,})/g,
			"[redacted]",
		)
		.replace(/[A-Za-z0-9+/=_-]{40,}/g, "[redacted]")
		.replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, "[redacted]")
		.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted]")
		.replace(/[A-Za-z0-9.-]*\.ts\.net\b/gi, "[redacted]")
		.replace(/(^|[\s(])~?\/[^\s)]*/g, "$1[path]")
		.replace(/\b[\w.-]+\/[\w.-]+#\d+/g, "[ref]")
		.replace(/#\d+/g, "[ref]")
		.replace(/[^A-Za-z0-9 .,:;()'"_/+=\-\n[\]]/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (s.length > max) s = `${s.slice(0, max - 3)}...`;
	return s;
}

/** Scrubbed text as an inert block in a comment. */
export const codeBlock = (s) => `\`\`\`text\n${s}\n\`\`\``;

/** Problems with the agent's commits, from `git diff --name-only`. */
export function agentChangeProblems(files) {
	const bad = matching(files, AGENT_FORBIDDEN);
	return bad.length > 0 ? [`changes files it may not: ${bad.join(", ")}`] : [];
}

/** The agent's result file, validated. */
export function parseResult(text) {
	let r;
	try {
		r = JSON.parse(text);
	} catch {
		return {
			status: "cannot-fix",
			summary: "The agent wrote no readable result.",
		};
	}
	const status = r?.status === "fixed" ? "fixed" : "cannot-fix";
	const summary = typeof r?.summary === "string" ? r.summary : "";
	return { status, summary: summary || "(no summary)" };
}

// --- Effects ---------------------------------------------------------------

const say = (...a) => console.log("dependabot-sweep:", ...a);

function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		...opts,
	});
	if (r.error) throw r.error;
	if (r.status !== 0 && !opts.allowFail) throw runError(cmd, args, r);
	return r;
}
const out = (cmd, args, opts) => run(cmd, args, opts).stdout;
const gh = (args, opts) => out("gh", args, opts);
const ghJson = (args, opts) => JSON.parse(gh(args, opts) || "null");

function loadState(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

function gatherFacts(n, ctx) {
	const view = (fields) => ghJson(["pr", "view", String(n), "--json", fields]);
	const pr = view(
		"number,title,author,state,isDraft,headRefName,headRefOid,baseRefName,mergeStateStatus,mergeable,body,files,comments",
	);
	const sha = pr.headRefOid;
	const commits = ghJson([
		"api",
		`repos/{owner}/{repo}/pulls/${n}/commits?per_page=100`,
	]).map((c) => ({
		sha: c.sha,
		author: c.author?.login ?? null,
		committer: c.committer?.login ?? null,
		verified: c.commit?.verification?.verified === true,
		message: String(c.commit?.message ?? ""),
	}));
	const checksOf = (extra) => {
		const r = run(
			"gh",
			[
				"pr",
				"checks",
				String(n),
				"--json",
				"name,bucket,link,workflow",
				...extra,
			],
			{ allowFail: true },
		);
		try {
			return JSON.parse(r.stdout || "[]");
		} catch {
			return [];
		}
	};
	const checks = checksOf([]);
	const required = [...new Set(checksOf(["--required"]).map((c) => c.name))];
	const runs = {};
	for (const c of checks) {
		const m = /\/actions\/runs\/(\d+)\/job\//.exec(c.link ?? "");
		if (m && !ok(c.bucket) && !runs[m[1]]) {
			const r = ghJson([
				"run",
				"view",
				m[1],
				"--json",
				"attempt,headSha,headBranch,jobs",
			]);
			runs[m[1]] = {
				attempt: r.attempt,
				headSha: r.headSha,
				headBranch: r.headBranch,
				jobs: (r.jobs ?? []).map((j) => ({
					id: j.databaseId,
					name: j.name,
					conclusion: j.conclusion,
					steps: (j.steps ?? []).map((s) => ({
						name: s.name,
						conclusion: s.conclusion,
					})),
				})),
			};
		}
	}
	// What the PR's head changes against where it forked from master
	// (fetched by name, checked), read from git, not from the PR's text.
	const botMessages = commits
		.filter((c) => c.author === BOT)
		.map((c) => c.message);
	const names = dependabotNames(pr.title, botMessages);
	const bump = bumpFromTitle(pr.title);
	let breaking = [];
	let baseLock = null;
	let headLock = null;
	let mp = ["its head could not be read"];
	if (BRANCH_RE.test(pr.headRefName) && SHA_RE.test(sha)) {
		run("git", [
			"fetch",
			"-q",
			"origin",
			"master",
			`refs/heads/${pr.headRefName}`,
		]);
		// The PR's head must be what was fetched, or the check below would
		// read another commit: fail rather than skip it.
		const heads = out("git", [
			"ls-remote",
			"origin",
			`refs/heads/${pr.headRefName}`,
		]);
		if (!heads.startsWith(sha))
			throw new Error("the PR's head moved while reading it; next run");
		const base = out("git", ["merge-base", "origin/master", sha]).trim();
		baseLock = lockAt(base);
		headLock = lockAt(sha);
		const pkgAt = (rev) => {
			const r = run("git", ["show", `${rev}:package.json`], {
				allowFail: true,
			});
			try {
				return r.status === 0 ? JSON.parse(r.stdout) : null;
			} catch {
				return null;
			}
		};
		const basePkg = pkgAt(base);
		const headPkg = pkgAt(sha);
		const files = out("git", ["diff", "--name-only", base, sha])
			.trim()
			.split("\n")
			.filter(Boolean);
		const addedLockLines = out("git", [
			"diff",
			"--no-ext-diff",
			"--unified=0",
			base,
			sha,
			"--",
			"pnpm-lock.yaml",
		])
			.split("\n")
			.filter((l) => l.startsWith("+") && !l.startsWith("+++"))
			.map((l) => l.slice(1));
		mp = manifestProblems({ files, basePkg, headPkg, names, addedLockLines });
		breaking = breakingBumps(basePkg, headPkg);
		if (bump && isBreaking(bump.from, bump.to))
			breaking.push({ ...bump, kind: "major" });
		if (metadataMajor(botMessages) && breaking.length === 0)
			breaking.push({
				name: names.join(", "),
				from: null,
				to: "a new major",
				kind: "major",
			});
	}
	// Code scanning results the ruleset requires, by their check runs on
	// the head (the ruleset itself isn't a check `gh pr checks` lists).
	const scanRuns = [];
	if (SHA_RE.test(sha ?? ""))
		for (const tool of ctx.scanTools)
			for (const r of ghJson([
				"api",
				`repos/{owner}/{repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(tool)}&per_page=100`,
			])?.check_runs ?? [])
				scanRuns.push({ name: r.name, app: r.app?.slug, status: r.status });
	const scanWorkflowRuns =
		ctx.scanTools.length > 0 && SHA_RE.test(sha ?? "")
			? (
					ghJson([
						"api",
						`repos/{owner}/{repo}/actions/runs?head_sha=${sha}&per_page=100`,
					])?.workflow_runs ?? []
				).map((r) => ({
					name: r.name,
					status: r.status,
					updatedAt: r.updated_at,
				}))
			: [];
	const mine = (pr.comments ?? []).filter((c) => c.author?.login === ctx.me);
	return {
		pr: {
			...pr,
			author: pr.author?.login ?? "",
			files: (pr.files ?? []).map((x) => x.path),
		},
		commits,
		sweepShas: ctx.state.sweepShas ?? [],
		update: updateKind({
			title: pr.title,
			messages: botMessages,
			alerts: ctx.alerts,
			baseLock,
			headLock,
		}),
		manifestProblems: mp,
		breaking,
		names,
		agentEnabled: ctx.agentEnabled,
		checks,
		required,
		runs,
		rebaseAsked: Boolean(ctx.state.rebaseAsked?.[sha]),
		agentTried: Boolean(ctx.state.agentTried?.[sha]),
		scanTools: ctx.scanTools,
		scansMissing: missingScans(ctx.scanTools, scanRuns),
		scanRebase: ctx.state.scanRebaseAsked?.[String(n)] ?? null,
		scanWorkflowRuns,
		now: Date.now(),
		note: releaseNote(
			bump,
			ctx.alerts,
			(pr.files ?? []).map((x) => x.path),
		),
		bump,
		commented: (key) => mine.some((c) => c.body.includes(marker(key))),
	};
}

/** lockedVersions() at a commit already fetched, or null. */
function lockAt(rev) {
	const r = run("git", ["show", `${rev}:pnpm-lock.yaml`], { allowFail: true });
	return r.status === 0 ? lockedVersions(r.stdout) : null;
}

/** The lockfiles at an open PR's merge-base and head, null when unreadable. */
function prLocks({ number, headRefName, headRefOid: sha }) {
	try {
		if (!BRANCH_RE.test(headRefName) || !SHA_RE.test(sha))
			throw new Error("not a dependabot/ branch at a commit");
		run("git", ["fetch", "-q", "origin", `refs/heads/${headRefName}`]);
		const base = out("git", ["merge-base", "origin/master", sha]).trim();
		return { number, base: lockAt(base), head: lockAt(sha) };
	} catch {
		return { number, base: null, head: null };
	}
}

/** alertReport() on what's open now: read before the sweep merges any. */
function reportAlerts(found, prs) {
	const some = (found.alerts ?? []).length > 0;
	if (some)
		run("git", ["fetch", "-q", "origin", "master"], { allowFail: true });
	return alertReport({
		...found,
		masterLock: some ? lockAt("origin/master") : null,
		prs: some ? prs.map(prLocks) : [],
		now: Date.now(),
	});
}

const marker = (key) => `<!-- crb-sweep:${key} -->`;

function comment(n, text, key, ctx) {
	const file = join(ctx.tmp, `comment-${n}.md`);
	writeFileSync(file, `${text}${key ? `\n\n${marker(key)}` : ""}\n`);
	gh(["pr", "comment", String(n), "--body-file", file]);
}

/** The bubblewrap sandbox the agent (and the PR's install) runs in. */
export function sandboxArgs({ home, repo, worktree, emptyDir, gitdir }) {
	const a = [
		"--die-with-parent",
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
	];
	const rw = (p) => existsSync(p) && a.push("--bind", p, p);
	const ro = (p) => existsSync(p) && a.push("--ro-bind", p, p);
	const hideDir = (p) => existsSync(p) && a.push("--tmpfs", p);
	const hideFile = (p) => existsSync(p) && a.push("--ro-bind", "/dev/null", p);
	a.push("--tmpfs", "/tmp", "--tmpfs", "/dev/shm");
	rw(worktree);
	rw(join(home, ".cache"));
	rw(join(home, ".local/share/pnpm"));
	// git: only the object store and this worktree's own git dir are
	// writable (commits); the repository's config, hooks and refs aren't,
	// nor the files that say where the worktree's repository is.
	rw(join(repo, ".git/objects"));
	if (gitdir) {
		rw(gitdir);
		ro(join(gitdir, "commondir"));
		ro(join(gitdir, "gitdir"));
	}
	rw(join(home, ".claude"));
	rw(join(home, ".claude.json"));
	for (const p of ["settings.json", "settings.local.json", "CLAUDE.md"])
		ro(join(home, ".claude", p));
	for (const p of [
		"hooks",
		"plugins",
		"skills",
		"agents",
		"commands",
		"output-styles",
	])
		ro(join(home, ".claude", p));
	hideDir(join(home, ".claude/projects")); // transcripts and memory
	hideDir(join(home, ".config"));
	ro(join(home, ".config/carbonless")); // the test queue's config
	ro(join(home, ".config/git")); // the commit identity
	hideDir(join(home, ".local/state"));
	hideDir(join(home, ".ssh"));
	hideDir(join(home, "carbonless-private"));
	hideDir(join(home, ".aws"));
	hideDir(join(home, ".docker"));
	for (const f of [
		".npmrc",
		".netrc",
		".git-credentials",
		".pypirc",
		".bash_history",
	])
		hideFile(join(home, f));
	hideFile(join(repo, "CLAUDE.local.md"));
	hideDir(join(repo, ".superpowers"));
	a.push("--setenv", "GH_CONFIG_DIR", emptyDir);
	for (const v of [
		"GH_TOKEN",
		"GITHUB_TOKEN",
		"GH_ENTERPRISE_TOKEN",
		"GITHUB_ENTERPRISE_TOKEN",
		"LINEAR_API_KEY",
		"NPM_TOKEN",
		"NODE_AUTH_TOKEN",
		"SSH_AUTH_SOCK",
	])
		a.push("--unsetenv", v);
	a.push("--setenv", "GIT_TERMINAL_PROMPT", "0", "--chdir", worktree);
	return a;
}

/** The agent's claude command (inside the sandbox). */
export function agentArgs({ worktree, home }) {
	const w = `/${worktree}`; // "//abs/path": an absolute path rule
	const allowed = [
		`Read(${w}/**)`,
		`Edit(${w}/**)`,
		"Grep",
		"Glob",
		"Bash(pnpm lint)",
		"Bash(pnpm typecheck)",
		"Bash(pnpm test *)",
		"Bash(git status*)",
		"Bash(git diff*)",
		"Bash(git log*)",
		"Bash(git show*)",
		"Bash(git add *)",
		"Bash(git commit *)",
	];
	const h = `/${home}`;
	const denied = [
		"Bash(git -c*)",
		"Bash(git -C*)",
		"Bash(git * -c *)",
		"Bash(git *--exec*)",
		"Bash(git *--ext-diff*)",
		"Bash(git *--textconv*)",
		"Bash(git *--output*)",
		`Edit(${w}/.git)`,
		`Edit(${w}/.github/**)`,
		`Edit(${w}/scripts/release*)`,
		`Edit(${w}/package.json)`,
		`Edit(${w}/pnpm-lock.yaml)`,
		`Edit(${w}/.claude/**)`,
		`Edit(${w}/node_modules/**)`,
		`Edit(${w}/.crb-dev/sweep/pr.json)`,
		`Edit(${w}/.crb-dev/sweep/failure.log)`,
		`Read(${h}/.config/**)`,
		`Read(${h}/.local/state/**)`,
		`Read(${h}/.ssh/**)`,
		`Read(${h}/.claude/**)`,
		`Read(${h}/.claude.json)`,
		`Read(${h}/.npmrc)`,
		`Read(${h}/carbonless-private/**)`,
	];
	return [
		"-p",
		"--safe-mode",
		"--strict-mcp-config",
		"--mcp-config",
		'{"mcpServers":{}}',
		"--setting-sources",
		"project",
		"--name",
		"dependabot-sweep-fix",
		"--tools",
		"Read,Edit,Write,Grep,Glob,Bash",
		"--permission-mode",
		"dontAsk",
		"--permission-prompts",
		"none",
		"--allowedTools",
		...allowed,
		"--disallowedTools",
		...denied,
		"--output-format",
		"stream-json",
		"--verbose",
	];
}

function runAgent(n, facts, action, ctx) {
	const { pr } = facts;
	const sha = pr.headRefOid;
	const wt = join(
		ctx.root,
		".worktrees",
		`dependabot-sweep-${ctx.stamp}-pr${n}`,
	);
	const emptyDir = mkdtempSync(join(ctx.tmp, "gh-"));
	const cleanup = () => {
		run("git", ["worktree", "remove", "--force", wt], { allowFail: true });
	};
	ctx.cleanups.push(cleanup);
	try {
		run("git", ["worktree", "add", "-q", "--detach", wt, sha]);
		// Read now, before anything untrusted runs in the worktree.
		const gitdir = realpathSync(
			out("git", ["-C", wt, "rev-parse", "--absolute-git-dir"]).trim(),
		);
		const box = (cmd) => [
			...sandboxArgs({
				home: ctx.home,
				repo: ctx.root,
				worktree: wt,
				emptyDir,
				gitdir,
			}),
			"--",
			...cmd,
		];
		// The PR's lockfile, installed inside the sandbox (its packages' code
		// is untrusted too).
		run(
			"bwrap",
			box(["pnpm", "install", "--frozen-lockfile", "--prefer-offline"]),
			{
				stdio: ["ignore", "inherit", "inherit"],
			},
		);
		const dir = join(wt, ".crb-dev", "sweep");
		mkdirSync(dir, { recursive: true });
		const log = run(
			"gh",
			[
				"run",
				"view",
				action.failure.runId,
				"--job",
				action.failure.jobId,
				"--log-failed",
			],
			{ allowFail: true },
		).stdout;
		writeFileSync(
			join(dir, "failure.log"),
			log.split("\n").slice(-400).join("\n"),
		);
		writeFileSync(
			join(dir, "pr.json"),
			JSON.stringify(
				{
					number: n,
					title: pr.title,
					branch: pr.headRefName,
					head: sha,
					files: pr.files,
					bump: facts.bump,
					failedCheck: action.failure.check,
					failureKind: action.failure.kind,
				},
				null,
				2,
			),
		);
		const resultFile = join(dir, "result.json");
		const prompt = `${ctx.instructions}\n\n## This run\n\nWorktree: ${wt} (the PR's head, ${sha}, dependencies installed).\nInputs: .crb-dev/sweep/pr.json and .crb-dev/sweep/failure.log.\nWrite your result to .crb-dev/sweep/result.json.\n`;
		const jsonl = join(ctx.stateDir, `${ctx.stamp}-pr${n}.jsonl`);
		say(`#${n}: agent starts (log ${jsonl})`);
		const r = spawnSync(
			"bwrap",
			box([
				"timeout",
				"--kill-after=1m",
				ctx.timeout,
				"claude",
				...agentArgs({ worktree: wt, home: ctx.home }),
			]),
			{ input: prompt, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
		);
		writeFileSync(jsonl, r.stdout ?? "");
		if (r.status !== 0)
			say(
				`#${n}: agent exited ${r.status}: ${(r.stderr ?? "").trim().split("\n").slice(-5).join(" | ")}`,
			);
		ctx.state.agentTried = {
			...ctx.state.agentTried,
			[sha]: new Date().toISOString(),
		};
		ctx.saveState();
		const result = parseResult(
			existsSync(resultFile) ? readFileSync(resultFile, "utf8") : "",
		);
		// From here on, nothing the agent could have written is run or
		// trusted: the worktree's HEAD is read as a bare commit id, and every
		// git command runs in the main repository (its config and hooks were
		// read-only to the sandbox).
		let problems = [];
		let head = "";
		let files = [];
		if (result.status === "fixed") {
			head = readFileSync(join(gitdir, "HEAD"), "utf8").trim();
			if (!SHA_RE.test(head)) {
				problems.push("its worktree isn't on a plain commit");
			} else {
				const ancestor =
					run("git", ["merge-base", "--is-ancestor", sha, head], {
						allowFail: true,
					}).status === 0;
				if (!ancestor)
					problems.push("its commits don't build on the PR's head");
				else
					files = out("git", ["diff", "--name-only", sha, head])
						.trim()
						.split("\n")
						.filter(Boolean);
				if (ancestor && files.length === 0)
					problems.push("it committed nothing");
				problems = [...problems, ...agentChangeProblems(files)];
			}
		}
		const summary = scrub(result.summary);
		if (result.status !== "fixed" || problems.length > 0) {
			const why =
				problems.length > 0
					? `\n\nNot pushed:\n\n${codeBlock(scrub(problems.join("; "), 300))}`
					: "";
			comment(
				n,
				`Dependabot sweep: a job of run ${action.failure.runId} fails and the sweep couldn't fix it. The agent's notes:\n\n${codeBlock(summary)}${why}`,
				`agent:${sha}`,
				ctx,
			);
			return `agent: ${result.status}${problems.length ? ` (refused: ${problems.join("; ")})` : ""}`;
		}
		// One commit of exactly the checked tree on the PR's head, with a
		// fixed message and the trailer (no agent text in git history).
		const msgFile = join(ctx.tmp, `msg-${n}.txt`);
		writeFileSync(
			msgFile,
			`Adapt to ${pr.title.replace(/[^\w .@/-]/g, "").slice(0, 100)}\n\n${TRAILER}: ${ctx.stamp}\n`,
		);
		const newSha = out("git", [
			"commit-tree",
			`${head}^{tree}`,
			"-p",
			sha,
			"-F",
			msgFile,
		]).trim();
		ctx.state.sweepShas = [
			...new Set([...(ctx.state.sweepShas ?? []), newSha]),
		].slice(-500);
		ctx.saveState();
		run("git", [
			"push",
			"-q",
			`--force-with-lease=refs/heads/${pr.headRefName}:${sha}`,
			"origin",
			`${newSha}:refs/heads/${pr.headRefName}`,
		]);
		comment(
			n,
			`Dependabot sweep: pushed ${newSha.slice(0, 7)} to fix a job of run ${action.failure.runId}. The agent's notes:\n\n${codeBlock(summary)}`,
			`fixed:${newSha}`,
			ctx,
		);
		return `agent: fixed, pushed ${newSha.slice(0, 7)}`;
	} finally {
		cleanup();
		rmSync(emptyDir, { recursive: true, force: true });
	}
}

function baseWorktree(ctx) {
	if (ctx.base) return ctx.base;
	const wt = join(ctx.root, ".worktrees", `dependabot-sweep-${ctx.stamp}-base`);
	ctx.cleanups.push(() =>
		run("git", ["worktree", "remove", "--force", wt], { allowFail: true }),
	);
	run("git", ["worktree", "add", "-q", "--detach", wt, "origin/master"]);
	run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], {
		cwd: wt,
		stdio: ["ignore", "ignore", "inherit"],
	});
	ctx.base = wt;
	return wt;
}

function mergeOk(n, ctx) {
	const r = run("pnpm", ["release", "merge-ok", String(n)], {
		cwd: baseWorktree(ctx),
		allowFail: true,
	});
	return { ok: r.status === 0, text: `${r.stdout}${r.stderr}`.trim() };
}

function act(n, facts, action, ctx) {
	const { pr } = facts;
	const sha = pr.headRefOid;
	const once = (key, text) => {
		if (facts.commented(key)) return "already commented";
		comment(n, text, key, ctx);
		return "commented";
	};
	switch (action.type) {
		case "skip":
		case "wait":
			return action.type;
		case "owner":
			return once(
				action.key,
				`Dependabot sweep: not merging this automatically: ${action.comment ?? "see the sweep's local log."}`,
			);
		case "rebase": {
			comment(n, "@dependabot rebase", null, ctx);
			ctx.state = recordRebase(
				ctx.state,
				n,
				sha,
				action,
				new Date().toISOString(),
			);
			ctx.saveState();
			return "asked Dependabot to rebase";
		}
		case "add-note": {
			const file = join(ctx.tmp, `body-${n}.md`);
			writeFileSync(file, `${pr.body.trimEnd()}\n\n${action.note}\n`);
			gh(["pr", "edit", String(n), "--body-file", file]);
			return `added "${action.note}"`;
		}
		case "refresh-note": {
			const m = mergeOk(n, ctx);
			return `merge-ok (reruns the note check): ${m.ok ? "ok" : m.text.split("\n").pop()}`;
		}
		case "rerun": {
			for (const id of action.runIds) gh(["run", "rerun", id, "--failed"]);
			return `reran ${action.runIds.join(", ")}`;
		}
		case "agent":
			return runAgent(n, facts, action, ctx);
		case "merge": {
			const m = mergeOk(n, ctx);
			if (!m.ok) {
				if (/frozen|freeze/i.test(m.text))
					return once(
						`freeze:${sha}`,
						"Dependabot sweep: master is frozen for a release; this waits until the release is out.",
					);
				return `merge-ok refused: ${m.text.split("\n").pop()}`;
			}
			const now = ghJson([
				"pr",
				"view",
				String(n),
				"--json",
				"headRefOid",
			]).headRefOid;
			if (now !== sha) return "head moved; next run";
			try {
				gh([
					"pr",
					"merge",
					String(n),
					"--merge",
					"--admin",
					"--match-head-commit",
					sha,
				]);
			} catch (e) {
				// The check runs said the scans were there, the ruleset says
				// not: handle it as missing results.
				if (!isScanRefusal(e)) throw e;
				const tools = facts.scanTools?.length ? facts.scanTools : ["CodeQL"];
				const again = decide({ ...facts, scansMissing: tools });
				if (again.type === "merge") throw e;
				return `merge refused for missing code scanning results; ${again.type} (${again.reason}): ${act(n, facts, again, ctx)}`;
			}
			return `merged ${sha.slice(0, 7)}`;
		}
		default:
			throw new Error(`unknown action ${action.type}`);
	}
}

function main(argv) {
	let dryRun = false;
	let ref = "";
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--dry-run") dryRun = true;
		else if (argv[i] === "--ref") ref = argv[++i] ?? "";
		else {
			console.error(`dependabot-sweep: unknown argument ${argv[i]}`);
			return 2;
		}
	}
	const fake = process.env.CRB_SWEEP_PRS;
	if (fake !== undefined && !dryRun) {
		console.error(
			"dependabot-sweep: CRB_SWEEP_PRS is honoured with --dry-run only",
		);
		return 2;
	}
	const root = out("git", ["rev-parse", "--show-toplevel"]).trim();
	process.chdir(root);
	const open = ghJson([
		"pr",
		"list",
		"--author",
		"app/dependabot",
		"--state",
		"open",
		"--limit",
		"100",
		"--json",
		"number,headRefName,headRefOid",
	]);
	let numbers;
	if (fake !== undefined) {
		numbers = fake.split(/\s+/).filter(Boolean);
		if (numbers.some((x) => !/^\d+$/.test(x))) {
			console.error(`dependabot-sweep: CRB_SWEEP_PRS: not PR numbers: ${fake}`);
			return 2;
		}
	} else {
		numbers = open.map((p) => String(p.number)).sort((a, b) => a - b);
	}
	const home = homedir();
	const stateDir = join(
		process.env.XDG_STATE_HOME || join(home, ".local/state"),
		"carbonless",
		"dependabot-sweep",
	);
	const stateFile = join(stateDir, "state.json");
	const stamp = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
	const lines = [];
	const log = (line) => {
		say(line);
		lines.push(line);
	};
	const saveLog = () => {
		if (dryRun) return;
		mkdirSync(stateDir, { recursive: true });
		appendFileSync(
			join(stateDir, `${stamp.slice(0, 10)}.log`),
			`${stamp}\n${lines.join("\n")}\n`,
		);
	};
	const found = readAlerts(ghJson);
	for (const line of reportAlerts(found, open)) log(line);
	if (numbers.length === 0) {
		say("no open Dependabot PRs; nothing to do");
		saveLog();
		return 0;
	}
	const instructionsPath = "docs/agents/dependabot-sweep.md";
	const ctx = {
		root,
		home,
		stateDir,
		stamp,
		timeout: process.env.CRB_SWEEP_TIMEOUT || "90m",
		state: loadState(stateFile),
		saveState: () => {
			if (!dryRun)
				writeFileSync(stateFile, `${JSON.stringify(ctx.state, null, 1)}\n`);
		},
		instructions: ref
			? out("git", ["show", `${ref}:${instructionsPath}`])
			: readFileSync(instructionsPath, "utf8"),
		me: gh(["api", "user", "--jq", ".login"]).trim(),
		// The local fix agent is off unless CRB_SWEEP_AGENT=on: a failure the
		// update caused then gets an owner comment instead.
		agentEnabled: agentEnabledFrom(process.env).on,
		alerts: found.alerts,
		// Code scanning tools master's rules require results from.
		scanTools: (
			ghJson(["api", "repos/{owner}/{repo}/rules/branches/master"]) ?? []
		)
			.filter((r) => r.type === "code_scanning")
			.flatMap((r) => r.parameters?.code_scanning_tools ?? [])
			.map((t) => String(t.tool ?? ""))
			.filter((t) => /^[\w .-]+$/.test(t)),
		cleanups: [],
		tmp: mkdtempSync(join(tmpdir(), "crb-sweep-")),
	};
	if (!dryRun) mkdirSync(stateDir, { recursive: true });
	const agentGuard = agentEnabledFrom(process.env);
	if (agentGuard.refused) say(agentGuard.refused);
	const cleanupAll = () => {
		for (const c of ctx.cleanups.splice(0)) c();
		rmSync(ctx.tmp, { recursive: true, force: true });
	};
	for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
		process.on(sig, () => {
			cleanupAll();
			process.exit(143);
		});
	let failed = false;
	try {
		for (const n of numbers) {
			let line;
			try {
				const facts = gatherFacts(n, ctx);
				const action = decide(facts);
				if (dryRun) {
					line = `#${n} ${facts.pr.title} | would: ${action.type} (${action.reason})`;
					if (action.type === "add-note") line += ` "${action.note}"`;
					if (action.type === "agent")
						line += `\n    agent: bwrap <sandbox> -- timeout ${ctx.timeout} claude ${agentArgs({ worktree: "<worktree>", home }).join(" ")}`;
				} else {
					const result = act(n, facts, action, ctx);
					line = `#${n} ${facts.pr.title} | ${action.type} (${action.reason}) | ${result}`;
				}
			} catch (e) {
				failed = true;
				line = `#${n} | error: ${e.message}`;
			}
			log(line);
		}
	} finally {
		cleanupAll();
	}
	saveLog();
	if (failed) say("FAILED: one or more PRs hit an error (above)");
	return failed ? 1 : 0;
}

const self = realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && realpathSync(process.argv[1]) === self) {
	// One sweep at a time: re-run under flock unless already holding it.
	if (!process.env.CRB_SWEEP_LOCKED && !process.argv.includes("--dry-run")) {
		const dir = join(
			process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
			"carbonless",
			"dependabot-sweep",
		);
		mkdirSync(dir, { recursive: true });
		const r = spawnSync(
			"flock",
			[
				"-n",
				"-E",
				"75",
				join(dir, ".lock"),
				process.execPath,
				self,
				...process.argv.slice(2),
			],
			{ stdio: "inherit", env: { ...process.env, CRB_SWEEP_LOCKED: "1" } },
		);
		if (r.status === 75) {
			say("another sweep is running; not starting a second");
			process.exit(0);
		}
		process.exit(r.status ?? 1);
	}
	process.exit(main(process.argv.slice(2)));
}
