/*
 * pnpm gallery-case <case> [--repo gallery|scratch] [--upto N] [--step]
 *                          [--new-pr|--reuse-pr] [--keep-body] [--readme]
 *                          [--dry-run]
 *
 * Builds a preset case (scripts/gallery/cases/<case>.ts, CAR-334) on the
 * gallery or the scratch repo: `base/<case>` and `case/<case>`, the PR, and
 * each patch set pushed in turn with the reviewer's marks made through this
 * worktree's crb (its .envrc: never the owner's 4747). See
 * scripts/gallery/README.md, "Preset cases".
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
	assertPlayground,
	type CaseDef,
	caseProblems,
	cleanGitEnv,
	fillBody,
	type PlannedCommit,
	type PlannedPush,
	playgroundRepo,
	privateCrbProblem,
	pushArgs,
	pushPlan,
	pushUrl,
	readmeRow,
	reviewLinkProblem,
	upsertReadmeRow,
} from "./gallery/case.js";
import { CrbReview } from "./gallery/crb-api.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "dist", "cli.js");
/** A crb or gh call that takes longer is stuck. */
const CALL_TIMEOUT_MS = 120_000;

const log = (line: string) => process.stderr.write(`gallery-case: ${line}\n`);

const USAGE =
	"usage: pnpm gallery-case <case> [--repo gallery|scratch] [--upto N] [--step] [--new-pr|--reuse-pr] [--keep-body] [--readme] [--dry-run]";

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
 * Refuses unless crb runs in this worktree's private environment (its
 * .envrc), whose server is never the owner's (privateCrbProblem).
 */
function checkPrivateCrb() {
	const xdg = process.env.XDG_CONFIG_HOME ?? "";
	const config = join(xdg, "carbonless", "config.json");
	const text = xdg && existsSync(config) ? readFileSync(config, "utf8") : null;
	const problem = privateCrbProblem(process.env, text);
	if (problem) throw new Error(problem);
	if (!existsSync(CLI)) throw new Error(`no ${CLI}: run pnpm build first`);
}

/**
 * The case's work clone of `repo` and what is done in it. Every git call
 * names the clone's git dir and runs without the caller's GIT_* variables,
 * and every push goes to the playground's URL, never a remote's name.
 */
class Clone {
	readonly dir: string;
	readonly #repo: string;
	readonly #gitDir: string;
	readonly #index: string;

	constructor(repo: string) {
		this.#repo = assertPlayground(repo);
		this.dir = mkdtempSync(join(tmpdir(), "crb-gallery-case-"));
		this.#gitDir = join(this.dir, "repo.git");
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
				this.#gitDir,
			],
			{
				cwd: this.dir,
				stdio: ["ignore", "ignore", "inherit"],
				env: cleanGitEnv(process.env),
			},
		);
	}

	git(args: string[], env: Record<string, string> = {}, input?: string) {
		return execFileSync("git", [`--git-dir=${this.#gitDir}`, ...args], {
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
		execFileSync("git", pushArgs(this.#gitDir, this.#repo, refs, force), {
			cwd: this.dir,
			stdio: ["ignore", "inherit", "inherit"],
			env: cleanGitEnv(process.env),
		});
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

/** `crb <repo>#<pr>` against this worktree's server: the review. */
function crbOpen(repo: string, pr: number): CrbReview {
	const out = execFileSync("node", [CLI, `${repo}#${pr}`], {
		encoding: "utf8",
		timeout: CALL_TIMEOUT_MS,
		// crb runs git too: never in the caller's repo.
		env: cleanGitEnv(process.env),
	}).trim();
	const link = out.split("\n").at(-1) ?? out;
	const problem = reviewLinkProblem(link);
	if (problem) throw new Error(problem);
	log(`review: ${link}`);
	return new CrbReview(link, (l) => log(`  ${l}`));
}

async function pause(question: string) {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	await rl.question(question);
	rl.close();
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
			step: { type: "boolean" },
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
	if (values.step && !process.stdin.isTTY) {
		throw new Error("--step waits for Enter: run it in a terminal");
	}
	if (!values["dry-run"]) checkPrivateCrb();

	const clone = new Clone(repo);
	try {
		const root = clone.root();
		const shas = materialize(clone, root, all);
		const heads = shas.map((s) => s.head);
		// The heads pushed only: a later patch set's SHA isn't on GitHub.
		const body = fillBody(def.body, heads.slice(0, plan.length));
		for (const p of plan) {
			const s = shas[p.patchset - 1] as { base: string; head: string };
			const how = p.rewrite ? "force-push" : "push";
			log(
				`PS${p.patchset}: ${how} ${s.head.slice(0, 7)}${p.baseMoved ? `, base moves to ${s.base.slice(0, 7)}` : ""}; ${p.marks.length} mark(s)`,
			);
		}
		if (values["dry-run"]) return;

		let pr = openPrs(repo, "head", `case/${def.name}`)[0] ?? null;
		// Every push moves base/<case> too: another PR on it would move with it.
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
		let review: CrbReview | null = null;
		if (pr !== null) {
			// The same PR: its review in this crb must not have patch sets
			// already, or the walk would continue an older one.
			review = crbOpen(repo, pr);
			const { patchsets } = await review.session();
			if (patchsets.length > 0) {
				throw new Error(
					`this crb already has ${patchsets.length} patch set(s) of #${pr}: --new-pr opens a fresh PR`,
				);
			}
		}
		for (const p of plan) {
			const s = shas[p.patchset - 1] as { base: string; head: string };
			clone.push({
				[`base/${def.name}`]: s.base,
				[`case/${def.name}`]: s.head,
			});
			log(`PS${p.patchset} pushed (${s.head.slice(0, 7)})`);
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
			}
			review ??= crbOpen(repo, pr);
			await review.waitHead(s.head);
			if (p.marks.length > 0) await review.mark(s.head, p.marks);
			if (values.step && p !== plan.at(-1)) {
				await pause(
					`PS${p.patchset} is up: look at ${review.url}, then Enter to push PS${p.patchset + 1} `,
				);
			}
		}
		if (pr === null || review === null) return;
		if (!values["keep-body"]) {
			ghWrite(
				repo,
				["pr", "edit", String(pr), "--title", def.title, "--body-file", "-"],
				body,
			);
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
		log(`done: PR #${pr}, review ${review.url}`);
		log(`README row: ${row}`);
	} finally {
		clone.cleanup();
	}
}

main().catch((error: unknown) => {
	log(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
