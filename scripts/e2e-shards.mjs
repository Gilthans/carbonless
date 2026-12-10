// Splits the e2e run into shards of about equal time (CAR-524), by each
// spec file's measured time per project, rather than Playwright's
// `--shard`, which cuts the test list into runs of equal count: one shard
// then got the heavy specs and ran 20% over the others. scripts/e2e.mjs
// turns `--shard=i/n` into $CRB_E2E_SHARD; playwright.config.ts keeps each
// project's files of shard i (shardMatchers). Plain JS (types in
// e2e-shards.d.mts): the config imports it.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Each (project, spec file)'s test time in ms from a traced CI run, keyed
 * `<project> <file from the repo root>`: `pnpm test-profile <e2e run>
 * --write-durations` refreshes it.
 */
export const E2E_DURATIONS_FILE = "e2e/shard-durations.json";

/** `<project> <file>`, the list's key. */
export const unitKey = (project, file) => `${project} ${file}`;

/** The checked-in list; empty when missing or unreadable. */
export function readE2eDurations(root) {
	try {
		const parsed = JSON.parse(
			readFileSync(path.join(root, E2E_DURATIONS_FILE), "utf8"),
		);
		if (!parsed || typeof parsed !== "object") return {};
		return Object.fromEntries(
			Object.entries(parsed).filter(
				([, ms]) => typeof ms === "number" && Number.isFinite(ms),
			),
		);
	} catch {
		return {};
	}
}

/** `i/n` (1-based) as { index, count }; throws on anything else. */
export function parseShard(value) {
	const m = /^(\d+)\/(\d+)$/.exec(value ?? "");
	const index = Number(m?.[1]);
	const count = Number(m?.[2]);
	if (!m || count < 1 || index < 1 || index > count) {
		throw new Error(`a shard is i/n with 1 <= i <= n, not "${value}"`);
	}
	return { index, count };
}

/**
 * The units (keys) of each of `count` shards. Longest first onto the
 * least loaded shard (ties: the lower shard), so every shard job computes
 * the same plan. A unit the list doesn't know (a new spec) weighs the
 * median of the known ones. Each unit lands in exactly one shard.
 */
export function planShards(keys, durations, count) {
	const known = keys
		.map((k) => durations[k])
		.filter((ms) => ms !== undefined)
		.sort((a, b) => a - b);
	const guess = known.length ? known[Math.floor(known.length / 2)] : 1000;
	const weight = (k) => durations[k] ?? guess;
	const sorted = [...keys].sort(
		(a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0),
	);
	const shards = Array.from({ length: count }, () => ({ ms: 0, keys: [] }));
	for (const k of sorted) {
		let least = shards[0];
		for (const s of shards) if (s.ms < least.ms) least = s;
		least.ms += weight(k);
		least.keys.push(k);
	}
	return shards.map((s) => s.keys.sort());
}

/** Spec files under `dir` (Playwright's default testMatch), sorted. */
function specFiles(dir) {
	let entries;
	try {
		entries = readdirSync(dir, { recursive: true });
	} catch {
		return [];
	}
	return entries
		.map((f) => String(f).replaceAll("\\", "/"))
		.filter((f) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(f))
		.sort();
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** `s` as a regex source, either slash matching either. */
const sepless = (s) => s.split(/[\\/]/).map(escapeRe).join("[\\\\/]");

/**
 * For shard `index` of `count`: each project's testMatch, a RegExp of its
 * spec files in that shard (one that matches nothing when it has none).
 * `projects`: { name, testDir } with testDir from the repo root.
 */
export function shardMatchers(root, projects, index, count) {
	const durations = readE2eDurations(root);
	const keys = [];
	const fileOf = new Map();
	for (const p of projects) {
		for (const f of specFiles(path.join(root, p.testDir))) {
			const file = `${p.testDir}/${f}`;
			const key = unitKey(p.name, file);
			keys.push(key);
			fileOf.set(key, { project: p.name, rel: f });
		}
	}
	const mine = new Set(planShards(keys, durations, count)[index - 1]);
	const out = {};
	for (const p of projects) {
		const rels = keys
			.filter((k) => mine.has(k) && fileOf.get(k).project === p.name)
			.map((k) => sepless(fileOf.get(k).rel));
		// Anchored at the project's own directory, so a file of the same
		// name elsewhere never matches.
		out[p.name] = rels.length
			? new RegExp(
					`^${sepless(path.join(root, p.testDir))}[\\\\/](${rels.join("|")})$`,
				)
			: /(?!)/;
	}
	return out;
}
