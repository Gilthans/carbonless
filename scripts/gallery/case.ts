/*
 * Preset patch sets (CAR-334): a gallery or scratch case described as a
 * base and an ordered list of pushes, each with the reviewer's marks to make
 * on it. This module is pure (no git, gh or network): the description's
 * shape and checks, the push plan, and the marks as crb's state changes.
 * `scripts/gallery-case.ts` runs a plan on GitHub; `e2e/preset-case.ts` runs
 * it against the fake gh.
 */
import { isAbsolute } from "node:path";
import {
	type LineRanges,
	normalize,
	subtract,
	union,
} from "../../src/shared/lineRanges.js";
import { changeFor, marksOf } from "../../src/shared/pieces.js";
import type {
	ClusterView,
	FileView,
	ReviewView,
	StateChange,
} from "../../src/shared/types.js";

/** Files a commit writes: path to content, `null` to delete it. */
export type Files = Record<string, string | null>;

/**
 * How a patch set reaches the PR branch:
 * - `append`: a commit on top of the previous head (a plain push);
 * - `amend`: the last commit rewritten with these changes too (a force-push);
 * - `squash`: every commit of the branch squashed into one (a force-push);
 * - `rebase`: the base branch moves first (`base`), then every commit is
 *   replayed onto it, plus this patch set's own when it has files (a
 *   force-push). A replayed commit writes its files whole, so where the
 *   base changed the same file the branch's version wins (no conflicts).
 */
type Push = "append" | "amend" | "squash" | "rebase";

/**
 * A mark the reviewer makes on a patch set, through crb's API, in the full
 * diff (the base branch as comparison base). Lines and clusters are named
 * by a line's text (trimmed); prefix it with `+ ` or `- ` to pick the side.
 * A name that matches no line, or more than one, fails the run.
 */
export type Mark =
	/** The file header's "Mark remaining reviewed" (every file without `file`). */
	| { do: "review-remaining"; file?: string }
	/** The file header's cross-off of every unreviewed cluster. */
	| { do: "cross-remaining"; file?: string; reason?: string }
	/** A cluster's own box or ⊘: the cluster holding line `cluster`. */
	| {
			do: "review" | "cross-off" | "unreview";
			file: string;
			cluster: string;
			reason?: string;
	  }
	/**
	 * Some lines of their clusters, as a since-view piece's box does:
	 * ticked (reviewed), crossed off, or back to unreviewed; the clusters'
	 * other lines keep their marks.
	 */
	| { do: "tick" | "cross" | "untick"; file: string; lines: string[] };

interface PatchSet {
	/** The commit message of this patch set's commit. */
	message: string;
	/** What this push changes, on top of the previous patch set's files. */
	files: Files;
	/** `append` by default; the first patch set is always an append. */
	push?: Push;
	/** With `rebase` only: the commit the base branch moves on by first. */
	base?: { message: string; files: Files };
	/** Made in order once GitHub reports this push as the PR's head. */
	marks?: Mark[];
}

export interface CaseDef {
	/** Branches `base/<name>` and `case/<name>`; lowercase, digits, dashes. */
	name: string;
	/** The PR's title. */
	title: string;
	/**
	 * The PR's description (Markdown). `{ps1}`, `{ps2}`… become the short
	 * SHAs of those patch sets' heads.
	 */
	body: string;
	/** The gallery README row's "What it shows" cell. */
	readme: string;
	/** The base branch's commit, on the repo's first commit. */
	base: { message: string; files: Files };
	patchsets: PatchSet[];
	/**
	 * The first commit's date (ISO); every later commit an hour more per
	 * patch set, so a rebuild makes the same commits (the same SHAs).
	 */
	date?: string;
}

/** A case's text file: its lines joined, with the final newline. */
export const text = (...lines: string[]) => `${lines.join("\n")}\n`;

/** The description, typed (a case file's default export). */
export const defineCase = (def: CaseDef): CaseDef => def;

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PUSHES: readonly Push[] = ["append", "amend", "squash", "rebase"];
const MARKS = [
	"review-remaining",
	"cross-remaining",
	"review",
	"cross-off",
	"unreview",
	"tick",
	"cross",
	"untick",
];

/** Why `path` can't be a file of a case, or null when it can. */
function pathProblem(path: string): string | null {
	if (path === "" || path.startsWith("/") || path.includes("\\")) {
		return "must be a relative path with forward slashes";
	}
	// biome-ignore lint/suspicious/noControlCharactersInRegex: what it refuses
	if (/[\x00-\x1f\x7f]/.test(path)) return "must not have control characters";
	const parts = path.split("/");
	if (parts.some((p) => p === "" || p === "." || p === "..")) {
		return "must not have empty, . or .. parts";
	}
	if (parts[0] === ".git") return "must not be under .git";
	return null;
}

function filesProblems(where: string, files: unknown): string[] {
	if (typeof files !== "object" || files === null || Array.isArray(files)) {
		return [`${where}: files must be an object of path to text or null`];
	}
	const out: string[] = [];
	for (const [path, content] of Object.entries(files)) {
		const p = pathProblem(path);
		if (p) out.push(`${where}: "${path}" ${p}`);
		if (content !== null && typeof content !== "string") {
			out.push(`${where}: "${path}" must be text or null`);
		}
	}
	return out;
}

function markProblems(where: string, mark: unknown): string[] {
	if (typeof mark !== "object" || mark === null) {
		return [`${where}: a mark must be an object`];
	}
	const m = mark as Record<string, unknown>;
	if (typeof m.do !== "string" || !MARKS.includes(m.do)) {
		return [`${where}: unknown mark "${String(m.do)}"`];
	}
	const out: string[] = [];
	const remaining = m.do === "review-remaining" || m.do === "cross-remaining";
	if (!remaining && typeof m.file !== "string") {
		out.push(`${where}: ${m.do} needs a file`);
	}
	if (m.file !== undefined && typeof m.file !== "string") {
		out.push(`${where}: file must be a path`);
	}
	if (["review", "cross-off", "unreview"].includes(m.do)) {
		if (typeof m.cluster !== "string") {
			out.push(`${where}: ${m.do} needs a cluster (a line's text)`);
		}
	}
	if (["tick", "cross", "untick"].includes(m.do)) {
		if (
			!Array.isArray(m.lines) ||
			m.lines.length === 0 ||
			m.lines.some((l) => typeof l !== "string")
		) {
			out.push(`${where}: ${m.do} needs lines (their text)`);
		}
	}
	return out;
}

/**
 * What is wrong with a case description (none: it can be built). A case
 * file is TypeScript, so most of this is checked by tsc too; this is for
 * what types can't say, and for a case loaded at run time.
 */
export function caseProblems(def: CaseDef): string[] {
	const out: string[] = [];
	if (typeof def.name !== "string" || !NAME.test(def.name)) {
		out.push("name: lowercase letters, digits and dashes");
	}
	for (const field of ["title", "body", "readme"] as const) {
		if (typeof def[field] !== "string" || def[field].trim() === "") {
			out.push(`${field}: required`);
		}
	}
	if (def.date !== undefined && Number.isNaN(Date.parse(def.date))) {
		out.push("date: not an ISO date");
	}
	if (typeof def.base?.message !== "string" || def.base.message === "") {
		out.push("base: a message is required");
	}
	out.push(...filesProblems("base", def.base?.files));
	if (!Array.isArray(def.patchsets) || def.patchsets.length === 0) {
		out.push("patchsets: at least one");
		return out;
	}
	def.patchsets.forEach((ps, i) => {
		const where = `PS${i + 1}`;
		const push = ps.push ?? "append";
		if (!PUSHES.includes(push)) out.push(`${where}: unknown push "${push}"`);
		if (i === 0 && push !== "append") {
			out.push(`${where}: the first patch set is an append`);
		}
		if (typeof ps.message !== "string" || ps.message === "") {
			out.push(`${where}: a message is required`);
		}
		out.push(...filesProblems(where, ps.files));
		if (push === "rebase" && !ps.base) {
			out.push(`${where}: a rebase needs the base's move (base)`);
		}
		if (ps.base && push !== "rebase") {
			out.push(`${where}: a base move goes with push "rebase"`);
		}
		if (ps.base) {
			if (typeof ps.base.message !== "string" || ps.base.message === "") {
				out.push(`${where}: the base move needs a message`);
			}
			out.push(...filesProblems(`${where} base`, ps.base.files));
		}
		(ps.marks ?? []).forEach((m, j) => {
			out.push(...markProblems(`${where} mark ${j + 1}`, m));
		});
	});
	return out;
}

/** A commit to make: its files on top of its parent's. */
export interface PlannedCommit {
	message: string;
	files: Files;
	/** Author and committer date (ISO). */
	date: string;
}

/** One push of the plan: the branches as they stand after it. */
export interface PlannedPush {
	/** 1-based. */
	patchset: number;
	/** The base branch: commits on the repo's first commit, in order. */
	base: PlannedCommit[];
	/** The PR branch: commits on the base branch's tip, in order. */
	head: PlannedCommit[];
	/** The base branch moved with this push. */
	baseMoved: boolean;
	/** A force-push: the new head doesn't descend from the previous one. */
	rewrite: boolean;
	/** The marks to make on this head (none on the last one of an --upto). */
	marks: Mark[];
}

const HOUR = 3_600_000;
const DEFAULT_DATE = "2026-01-01T12:00:00Z";

/** `files` with `more` on top (later wins; a null deletes). */
const merged = (files: Files, more: Files): Files => ({
	...files,
	...more,
});

/** The files a chain of commits writes, in order, as one change. */
export const flatten = (chain: readonly PlannedCommit[]): Files =>
	chain.reduce<Files>((acc, c) => merged(acc, c.files), {});

/**
 * The pushes that build `def`, through patch set `upto` (all by default).
 * With `upto` short of the last, that patch set's marks are left for the
 * reviewer: the run stops where they walk on from.
 */
export function pushPlan(def: CaseDef, upto?: number): PlannedPush[] {
	const problems = caseProblems(def);
	if (problems.length > 0) {
		throw new Error(`case ${def.name}:\n  ${problems.join("\n  ")}`);
	}
	const count = def.patchsets.length;
	const last = upto ?? count;
	if (!Number.isInteger(last) || last < 1 || last > count) {
		throw new Error(`--upto must be 1 to ${count}`);
	}
	const start = Date.parse(def.date ?? DEFAULT_DATE);
	const at = (n: number, k = 0) => new Date(start + n * HOUR + k * 60_000);
	const iso = (d: Date) => d.toISOString().replace(/\.000Z$/, "Z");
	let base: PlannedCommit[] = [
		{ message: def.base.message, files: def.base.files, date: iso(at(0)) },
	];
	let head: PlannedCommit[] = [];
	const out: PlannedPush[] = [];
	def.patchsets.slice(0, last).forEach((ps, i) => {
		const n = i + 1;
		const own: PlannedCommit = {
			message: ps.message,
			files: ps.files,
			date: iso(at(n)),
		};
		const push = ps.push ?? "append";
		let baseMoved = false;
		switch (push) {
			case "append":
				head = [...head, own];
				break;
			case "amend": {
				const prev = head.at(-1);
				head = [
					...head.slice(0, -1),
					{ ...own, files: merged(prev?.files ?? {}, ps.files) },
				];
				break;
			}
			case "squash":
				head = [{ ...own, files: merged(flatten(head), ps.files) }];
				break;
			case "rebase": {
				const move = ps.base as { message: string; files: Files };
				base = [
					...base,
					{ message: move.message, files: move.files, date: iso(at(n, -30)) },
				];
				baseMoved = true;
				head = Object.keys(ps.files).length > 0 ? [...head, own] : [...head];
				break;
			}
		}
		out.push({
			patchset: n,
			base: [...base],
			head: [...head],
			baseMoved,
			rewrite: push !== "append",
			marks: n === last && last < count ? [] : (ps.marks ?? []),
		});
	});
	return out;
}

/** `body` with `{psN}` as the short SHA of patch set N's head. */
export function fillBody(body: string, heads: readonly string[]): string {
	return body.replace(/\{ps(\d+)\}/g, (all, n: string) => {
		const sha = heads[Number(n) - 1];
		return sha ? sha.slice(0, 7) : all;
	});
}

// ---- marks as crb's state changes -----------------------------------------

/** A line named in a mark, found: its cluster and its index there. */
interface FoundLine {
	cluster: ClusterView;
	index: number;
}

function fileOf(view: ReviewView, path: string): FileView {
	const file = view.files.find((f) => f.path === path);
	if (!file) {
		const paths = view.files.map((f) => f.path).join(", ");
		throw new Error(`no file ${path} in the review (it has: ${paths})`);
	}
	return file;
}

/**
 * The one line of `file` named `name` (its text, trimmed; `+ ` or `- `
 * first for that side only). Throws when none or several match.
 */
export function findLine(file: FileView, name: string): FoundLine {
	const side = /^([+-]) /.exec(name)?.[1];
	const want = (side ? name.slice(2) : name).trim();
	const found: FoundLine[] = [];
	for (const cluster of file.clusters) {
		if (cluster.kind !== "lines") continue;
		if (side !== "+") {
			cluster.removed.forEach((l, i) => {
				if (l.trim() === want) found.push({ cluster, index: i });
			});
		}
		if (side !== "-") {
			cluster.added.forEach((l, i) => {
				if (l.trim() === want) {
					found.push({ cluster, index: cluster.removed.length + i });
				}
			});
		}
	}
	if (found.length === 1) return found[0] as FoundLine;
	const what = `"${name}" in ${file.path}`;
	if (found.length === 0) throw new Error(`no changed line ${what}`);
	throw new Error(
		`${found.length} changed lines match ${what}: prefix "+ " or "- ", or name another line`,
	);
}

/**
 * The state changes that make `mark` on `view`, as the page would send
 * them (FileDiff's file actions, pieces.ts for parts of clusters). Empty
 * when there is nothing to change (e.g. nothing left unreviewed).
 */
export function markChanges(view: ReviewView, mark: Mark): StateChange[] {
	switch (mark.do) {
		case "review-remaining":
		case "cross-remaining": {
			const files = mark.file ? [fileOf(view, mark.file)] : view.files;
			const state = mark.do === "review-remaining" ? "reviewed" : "crossed-off";
			const reason =
				mark.do === "cross-remaining" && mark.reason
					? { reason: mark.reason }
					: {};
			return files.flatMap((f) =>
				f.clusters
					.filter((c) => c.state === "unreviewed")
					.map((c) => ({ key: c.key, state, ...reason })),
			);
		}
		case "review":
		case "cross-off":
		case "unreview": {
			const { cluster } = findLine(fileOf(view, mark.file), mark.cluster);
			const state =
				mark.do === "review"
					? "reviewed"
					: mark.do === "cross-off"
						? "crossed-off"
						: "unreviewed";
			return [
				{
					key: cluster.key,
					state,
					...(mark.do === "cross-off" && mark.reason
						? { reason: mark.reason }
						: {}),
				},
			];
		}
		case "tick":
		case "cross":
		case "untick": {
			const file = fileOf(view, mark.file);
			const byCluster = new Map<string, { c: ClusterView; at: number[] }>();
			for (const name of mark.lines) {
				const { cluster, index } = findLine(file, name);
				const entry = byCluster.get(cluster.key) ?? { c: cluster, at: [] };
				entry.at.push(index);
				byCluster.set(cluster.key, entry);
			}
			return [...byCluster.values()].map(({ c, at }) => {
				const piece: LineRanges = normalize(at.map((i) => [i, i + 1]));
				const { reviewed, crossed } = marksOf(c);
				if (mark.do === "tick") {
					return changeFor(c, union(reviewed, piece), subtract(crossed, piece));
				}
				if (mark.do === "cross") {
					return changeFor(c, subtract(reviewed, piece), union(crossed, piece));
				}
				return changeFor(
					c,
					subtract(reviewed, piece),
					subtract(crossed, piece),
				);
			});
		}
	}
}

/** A short line for the log: what a mark does. */
export function describeMark(mark: Mark): string {
	switch (mark.do) {
		case "review-remaining":
		case "cross-remaining":
			return `${mark.do} ${mark.file ?? "(every file)"}`;
		case "review":
		case "cross-off":
		case "unreview":
			return `${mark.do} ${mark.file}: the cluster of "${mark.cluster}"`;
		default:
			return `${mark.do} ${mark.file}: ${mark.lines.map((l) => `"${l}"`).join(", ")}`;
	}
}

// ---- where a case may be written ------------------------------------------

/**
 * The only repositories a case is ever written to (CLAUDE.md: the owner's
 * two playgrounds). Every push and every gh write checks its repo here.
 */
const PLAYGROUNDS = {
	gallery: "Gilthans/carbonless-gallery",
	scratch: "Gilthans/carbonless-scratch",
} as const;

type Playground = keyof typeof PLAYGROUNDS;

/** `repo` (owner/name) when it is a playground; throws for any other. */
export function assertPlayground(repo: string): string {
	const ok = Object.values(PLAYGROUNDS).some(
		(p) => p.toLowerCase() === repo.toLowerCase(),
	);
	if (!ok) {
		throw new Error(
			`refusing to write to ${repo}: cases go only to ${Object.values(PLAYGROUNDS).join(" or ")}`,
		);
	}
	return repo;
}

/** The repo of `--repo <name>`: gallery (default) or scratch. */
export function playgroundRepo(name: string | undefined): string {
	const key = (name ?? "gallery") as Playground;
	if (!Object.hasOwn(PLAYGROUNDS, key)) {
		throw new Error(`--repo must be gallery or scratch, not ${name}`);
	}
	return assertPlayground(PLAYGROUNDS[key]);
}

/** The case's row of the gallery README's table. */
export function readmeRow(name: string, pr: number, what: string): string {
	const cell = what
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/\s*\n\s*/g, " ");
	return `| ${name} | #${pr} | ${cell} |`;
}

/**
 * The gallery README with the case's row (`| name | #pr | what |`) put in
 * its table: replacing the case's row, else after the table's last row.
 * Unchanged when there is no table.
 */
export function upsertReadmeRow(
	readme: string,
	name: string,
	pr: number,
	what: string,
): string {
	const row = readmeRow(name, pr, what);
	const lines = readme.split("\n");
	const own = lines.findIndex((l) => l.startsWith(`| ${name} |`));
	if (own >= 0) {
		lines[own] = row;
		return lines.join("\n");
	}
	let lastRow = -1;
	lines.forEach((l, i) => {
		if (/^\|.*\|\s*$/.test(l)) lastRow = i;
	});
	if (lastRow < 0) return readme;
	lines.splice(lastRow + 1, 0, row);
	return lines.join("\n");
}

// ---- never the owner's crb, never another repo ----------------------------

/** The owner's crb serve (CLAUDE.md, "Versions and instances"). */
const OWNER_PORT = 4747;

const PRIVATE = (dir: string) =>
	new RegExp(`[\\\\/]\\.crb-dev[\\\\/]${dir}[\\\\/]?$`);

/**
 * Why crb, run with `env`, might reach the owner's server, or null when
 * it can't: the worktree's .envrc sets both its state dir (where `crb`
 * finds its server) and its config dir, and that config (`configText`,
 * null when missing) names a port of its own. Without a port crb would
 * start, or find, one on 4747.
 */
export function privateCrbProblem(
	env: Record<string, string | undefined>,
	configText: string | null,
): string | null {
	const envrc =
		"run it in a worktree's private crb environment: `source .envrc` first (CLAUDE.md, Branch instance)";
	// crb ignores a relative XDG dir (src/server/paths.ts): the default's
	// server.json is the owner's.
	const state = env.XDG_STATE_HOME ?? "";
	const config = env.XDG_CONFIG_HOME ?? "";
	if (!isAbsolute(state) || !PRIVATE("state").test(state)) {
		return `XDG_STATE_HOME isn't a worktree's .crb-dev/state: ${envrc}`;
	}
	if (!isAbsolute(config) || !PRIVATE("config").test(config)) {
		return `XDG_CONFIG_HOME isn't a worktree's .crb-dev/config: ${envrc}`;
	}
	if (configText === null) {
		return "the worktree's crb config is missing: run scripts/crb-private-env.mjs";
	}
	let port: unknown;
	try {
		port = (JSON.parse(configText) as { serve?: { port?: unknown } }).serve
			?.port;
	} catch {
		return "the worktree's crb config isn't JSON";
	}
	// crb's config check puts 4747 in place of a port past 65535.
	if (
		typeof port !== "number" ||
		!Number.isInteger(port) ||
		port < 0 ||
		port > 65535
	) {
		return "the worktree's crb config names no serve.port: crb would use the owner's 4747";
	}
	if (port === OWNER_PORT) {
		return `the worktree's crb config sets port ${OWNER_PORT}, the owner's`;
	}
	return null;
}

/** Why a review link `crb <pr>` printed is no private one, or null. */
export function reviewLinkProblem(link: string): string | null {
	let url: URL;
	try {
		url = new URL(link);
	} catch {
		return `not a review link: ${link}`;
	}
	if (
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		!/\/r\/[^/]+\/?$/.test(url.pathname)
	) {
		return `not a review link: ${link}`;
	}
	const port =
		url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
	if (port === OWNER_PORT) {
		return `the review is on port ${OWNER_PORT}, the owner's crb: refusing to mark there`;
	}
	return null;
}

/** Variables that point git somewhere else than the directory it is given. */
const GIT_LOCATION = /^GIT_/;

/**
 * `env` without any GIT_* variable (GIT_DIR, GIT_INDEX_FILE… set by a hook
 * or a shell would point git at another repo) plus `extra`.
 */
export function cleanGitEnv(
	env: Record<string, string | undefined>,
	extra: Record<string, string> = {},
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v !== undefined && !GIT_LOCATION.test(k)) out[k] = v;
	}
	return { ...out, ...extra };
}

/** The URL a case is pushed to: the playground's own, never a remote name. */
export const pushUrl = (repo: string) =>
	`https://github.com/${assertPlayground(repo)}.git`;

/** `git push` args forcing `refs` (branch to SHA) onto `repo`, all or none. */
export function pushArgs(
	gitDir: string,
	repo: string,
	refs: Record<string, string>,
	force = true,
): string[] {
	return [
		`--git-dir=${gitDir}`,
		"push",
		"--quiet",
		...(force ? ["--force", "--atomic"] : []),
		pushUrl(repo),
		...Object.entries(refs).map(
			([branch, sha]) => `${sha}:refs/heads/${branch}`,
		),
	];
}
