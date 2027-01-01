/*
 * pnpm gallery-case <case> [--repo gallery|scratch] [--upto N]
 *                          [--new-pr|--reuse-pr] [--keep-body] [--readme]
 *                          [--dry-run]
 *
 * Builds a preset case (scripts/gallery/cases/<case>.ts, CAR-334) on the
 * gallery or the scratch repo: `base/<case>` and `case/<case>` at their
 * final commits, the preset branch `crb-preset/<case>` (one commit pinning
 * every patch set's head and base), and the PR with the preset's marker in
 * its body. No crb runs: whoever opens the PR gets the patch sets and
 * marks. Every mark is checked against the built commits first. See
 * scripts/gallery/README.md, "Preset cases".
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { PRESET_FILE, parsePresetFile } from "../src/shared/preset/file.js";
import {
	assertPlayground,
	type CaseDef,
	caseProblems,
	cleanGitEnv,
	type PlannedCommit,
	type PlannedPush,
	playgroundRepo,
	pushArgs,
	pushPlan,
	pushUrl,
	readmeRow,
	upsertReadmeRow,
} from "./gallery/case.js";
import {
	checkPreset,
	prBody,
	presetFile,
	presetMarker,
	uncheckedSources,
} from "./gallery/preset.js";

/** A crb or gh call that takes longer is stuck. */
const CALL_TIMEOUT_MS = 120_000;

const log = (line: string) => process.stderr.write(`gallery-case: ${line}\n`);

const USAGE =
	"usage: pnpm gallery-case <case> [--repo gallery|scratch] [--upto N] [--new-pr|--reuse-pr] [--keep-body] [--readme] [--dry-run]";

async function loadCase(name: string): Promise<CaseDef> {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error(USAGE);
	const file = join(import.meta.dirname, "gallery", "cases", `${name}.ts`);
	if (!existsSync(file)) throw new Error(`no case ${file}`);
	const def = ((await import(file)) as { default: CaseDef }).default;
	if (def.name !== name) {
		throw new Error(`${file} describes "${def.name}", not "${name}"`);
	}
	const problems = caseProblems(def);
	if (problems.length > 0) {
		throw new Error(`case ${name}:\n  ${problems.join("\n  ")}`);
	}
	return def;
}

/**
 * The case's work clone of `repo` and what is done in it. Every git call
 * names the clone's git dir and runs without the caller's GIT_* variables,
 * and every push goes to the playground's URL, never a remote's name.
 */
class Clone {
	readonly dir: string;
	readonly #repo: string;
	readonly gitDir: string;
	readonly #index: string;

	constructor(repo: string) {
		this.#repo = assertPlayground(repo);
		this.dir = mkdtempSync(join(tmpdir(), "crb-gallery-case-"));
		this.gitDir = join(this.dir, "repo.git");
		this.#index = join(this.dir, "case-index");
		log(`cloning ${repo}`);
		execFileSync(
			"git",
			[
				"clone",
				"--quiet",
				"--bare",
				"--filter=blob:none",
				pushUrl(repo),
				this.gitDir,
			],
			{
				cwd: this.dir,
				stdio: ["ignore", "ignore", "inherit"],
				env: cleanGitEnv(process.env),
			},
		);
	}

	git(args: string[], env: Record<string, string> = {}, input?: string) {
		return execFileSync("git", [`--git-dir=${this.gitDir}`, ...args], {
			cwd: this.dir,
			encoding: "utf8",
			env: cleanGitEnv(process.env, env),
			...(input === undefined ? {} : { input }),
		}).trim();
	}

	/** The repo's first commit on main: every case starts from it. */
	root(): string {
		return (
			this.git(["rev-list", "--max-parents=0", "main"]).split("\n").at(-1) ?? ""
		);
	}

	/** Commits `commit` on `parent` (no worktree: a private index). */
	commit(parent: string, c: PlannedCommit): string {
		const env = { GIT_INDEX_FILE: this.#index };
		this.git(["read-tree", parent], env);
		for (const [path, content] of Object.entries(c.files)) {
			if (content === null) {
				this.git(["update-index", "--force-remove", "--", path], env);
				continue;
			}
			const blob = this.git(["hash-object", "-w", "--stdin"], {}, content);
			this.git(
				["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`],
				env,
			);
		}
		const tree = this.git(["write-tree"], env);
		// Unsigned, so a rebuild makes the same SHAs whatever the user's config.
		return this.git(
			[
				"-c",
				"commit.gpgsign=false",
				"commit-tree",
				tree,
				"-p",
				parent,
				"-m",
				c.message,
			],
			{
				GIT_AUTHOR_NAME: "Gallery Author",
				GIT_AUTHOR_EMAIL: "gallery@example.com",
				GIT_COMMITTER_NAME: "Gallery Author",
				GIT_COMMITTER_EMAIL: "gallery@example.com",
				GIT_AUTHOR_DATE: c.date,
				GIT_COMMITTER_DATE: c.date,
			},
		);
	}

	chain(parent: string, commits: readonly PlannedCommit[]): string {
		return commits.reduce((at, c) => this.commit(at, c), parent);
	}

	/** Pushes `refs` (branch to SHA) to the playground's URL, all or none. */
	push(refs: Record<string, string>, force = true) {
		execFileSync("git", pushArgs(this.gitDir, this.#repo, refs, force), {
			cwd: this.dir,
			stdio: ["ignore", "inherit", "inherit"],
			env: cleanGitEnv(process.env),
		});
	}

	/** The preset commit: crb-preset.json alone, every named commit a parent. */
	presetCommit(content: string, pinned: readonly string[]): string {
		const blob = this.git(["hash-object", "-w", "--stdin"], {}, content);
		const tree = this.git(
			["mktree"],
			{},
			`100644 blob ${blob}\t${PRESET_FILE}\n`,
		);
		return this.git(
			[
				"-c",
				"commit.gpgsign=false",
				"commit-tree",
				tree,
				...pinned.flatMap((o) => ["-p", o]),
				"-m",
				"crb preset",
			],
			{
				GIT_AUTHOR_NAME: "Gallery Author",
				GIT_AUTHOR_EMAIL: "gallery@example.com",
				GIT_COMMITTER_NAME: "Gallery Author",
				GIT_COMMITTER_EMAIL: "gallery@example.com",
			},
		);
	}

	cleanup() {
		rmSync(this.dir, { recursive: true, force: true });
	}
}

/** `gh` writing to `repo`, which must be a playground. */
function ghWrite(repo: string, args: string[], input?: string): string {
	assertPlayground(repo);
	return execFileSync("gh", [...args, "-R", repo], {
		encoding: "utf8",
		timeout: CALL_TIMEOUT_MS,
		...(input === undefined ? {} : { input }),
	}).trim();
}

/** The open PRs of `repo` whose `side` (head or base) is `branch`. */
function openPrs(
	repo: string,
	side: "head" | "base",
	branch: string,
): number[] {
	const out = execFileSync(
		"gh",
		[
			"pr",
			"list",
			"-R",
			repo,
			`--${side}`,
			branch,
			"--state",
			"open",
			"--json",
			"number",
		],
		{ encoding: "utf8", timeout: CALL_TIMEOUT_MS },
	);
	return (JSON.parse(out) as { number: number }[]).map((p) => p.number);
}

/** The heads of every patch set (deterministic commits), and the plan's. */
function materialize(clone: Clone, root: string, plan: PlannedPush[]) {
	return plan.map((p) => {
		const base = clone.chain(root, p.base);
		return { base, head: clone.chain(base, p.head) };
	});
}

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			repo: { type: "string" },
			upto: { type: "string" },
			"new-pr": { type: "boolean" },
			"reuse-pr": { type: "boolean" },
			"keep-body": { type: "boolean" },
			readme: { type: "boolean" },
			"dry-run": { type: "boolean" },
		},
	});
	const name = positionals[0];
	if (!name || positionals.length > 1) throw new Error(USAGE);
	const def = await loadCase(name);
	const repo = playgroundRepo(values.repo);
	const upto = values.upto === undefined ? undefined : Number(values.upto);
	const plan = pushPlan(def, upto);
	const all = pushPlan(def);

	const clone = new Clone(repo);
	try {
		const root = clone.root();
		const shas = materialize(clone, root, all).slice(0, plan.length);
		const heads = shas.map((s) => s.head);
		const last = shas.at(-1) as { base: string; head: string };
		const file = presetFile(def, shas, upto);
		const keep = values["keep-body"] === true && !values["new-pr"];
		// A dry run looks at GitHub only for a body it is to keep.
		let pr =
			keep || !values["dry-run"]
				? (openPrs(repo, "head", `case/${def.name}`)[0] ?? null)
				: null;
		const kept =
			keep && pr !== null
				? execFileSync(
						"gh",
						[
							"pr",
							"view",
							String(pr),
							"-R",
							repo,
							"--json",
							"body",
							"-q",
							".body",
						],
						{ encoding: "utf8", timeout: CALL_TIMEOUT_MS },
					)
				: null;
		const body = prBody(def, heads, kept);
		for (const p of plan) {
			const s = shas[p.patchset - 1] as { base: string; head: string };
			const how = p.rewrite ? "force-push" : "push";
			log(
				`PS${p.patchset}: ${how} ${s.head.slice(0, 7)}${p.baseMoved ? `, base moves to ${s.base.slice(0, 7)}` : ""}; ${p.marks.length} mark(s)${p.triage ? ", a triage" : ""}`,
			);
		}
		log(
			`branches: base/${def.name} ${last.base.slice(0, 7)}, case/${def.name} ${last.head.slice(0, 7)}, crb-preset/${def.name}`,
		);
		log(`marker: ${presetMarker(def)}`);
		// The bytes crb will read, checked as crb checks them (limits too).
		const content = JSON.stringify(file, null, "\t");
		const parsed = await parsePresetFile(new TextEncoder().encode(content));
		if ("error" in parsed) {
			throw new Error(`crb would refuse the preset: ${parsed.error}`);
		}
		// Every mark and triage must apply to the commits as built: a published
		// case applies whole. A dry run checks it too (it writes nothing remote).
		log("checking the preset's marks and triages");
		const dropped = await checkPreset(
			clone.gitDir,
			parsed.preset,
			"main",
			body,
		);
		if (dropped.length > 0) {
			const lines = dropped.map((d) =>
				d.triage
					? `PS${d.patchset} triage (${d.why})`
					: `PS${d.patchset} ${d.file ?? ""}: ${d.line ?? ""} (${d.why})`,
			);
			throw new Error(
				`${dropped.length} mark(s) or triage(s) wouldn't apply:\n  ${lines.join("\n  ")}`,
			);
		}
		for (const source of uncheckedSources(parsed.preset, body)) {
			log(`not checked before the PR is there: ${source}`);
		}
		if (values["dry-run"]) return;
		const presetCommit = clone.presetCommit(content, [
			...new Set(shas.flatMap((s) => [s.head, s.base])),
		]);

		// base/<case> moves too: another PR on it would move with it.
		const others = openPrs(repo, "base", `base/${def.name}`).filter(
			(n) => n !== pr,
		);
		if (others.length > 0) {
			throw new Error(
				`base/${def.name} is the base of open PR(s) ${others.map((n) => `#${n}`).join(", ")}: refusing to force-push it`,
			);
		}
		if (pr !== null && !values["new-pr"] && !values["reuse-pr"]) {
			// Someone may be walking that PR: rebuilding it force-pushes it.
			throw new Error(
				`#${pr} is open on case/${def.name}: --reuse-pr force-pushes it again, --new-pr closes it and opens another`,
			);
		}
		if (pr !== null && values["new-pr"]) {
			log(`closing #${pr} for a new PR`);
			ghWrite(repo, ["pr", "close", String(pr)]);
			pr = null;
		}
		clone.push({
			[`base/${def.name}`]: last.base,
			[`case/${def.name}`]: last.head,
			[`crb-preset/${def.name}`]: presetCommit,
		});
		log(`pushed (preset ${presetCommit.slice(0, 7)})`);
		if (pr === null) {
			const url = ghWrite(
				repo,
				[
					"pr",
					"create",
					"-B",
					`base/${def.name}`,
					"-H",
					`case/${def.name}`,
					"--title",
					def.title,
					"--body-file",
					"-",
				],
				body,
			);
			const number = Number(url.split("/").at(-1));
			if (!Number.isInteger(number) || number <= 0) {
				throw new Error(`gh pr create answered ${url}, not a PR's URL`);
			}
			pr = number;
			log(`PR: ${url}`);
		} else if (kept === null) {
			ghWrite(
				repo,
				["pr", "edit", String(pr), "--title", def.title, "--body-file", "-"],
				body,
			);
		} else if (body !== kept) {
			ghWrite(repo, ["pr", "edit", String(pr), "--body-file", "-"], body);
			log("the kept body gets the preset's marker");
		}
		const row = readmeRow(def.name, pr, def.readme);
		if (values.readme) {
			const readme = clone.git(["show", "main:README.md"]);
			const next = upsertReadmeRow(readme, def.name, pr, def.readme);
			if (next !== readme) {
				const sha = clone.commit(clone.git(["rev-parse", "main"]), {
					message: `README: ${def.name} (#${pr})`,
					files: { "README.md": next.endsWith("\n") ? next : `${next}\n` },
					date: new Date().toISOString(),
				});
				// A fast-forward only: main is never force-pushed.
				clone.push({ main: sha }, false);
				log("README row updated on main");
			}
		}
		log(`done: PR #${pr}`);
		log(`README row: ${row}`);
	} finally {
		clone.cleanup();
	}
}

main().catch((error: unknown) => {
	log(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
