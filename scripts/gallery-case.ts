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
	fillBody,
	type PlannedCommit,
	type PlannedPush,
	playgroundRepo,
	pushPlan,
	readmeRow,
	upsertReadmeRow,
} from "./gallery/case.js";
import { CrbReview } from "./gallery/crb-api.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "dist", "cli.js");
const OWNER_PORT = 4747;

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
 * .envrc), whose server is never the owner's.
 */
function checkPrivateCrb() {
	const xdg = process.env.XDG_CONFIG_HOME ?? "";
	if (!/[\\/]\.crb-dev[\\/]config[\\/]?$/.test(xdg)) {
		throw new Error(
			"run it in a worktree's private crb environment: `source .envrc` first (CLAUDE.md, Branch instance)",
		);
	}
	const config = join(xdg, "carbonless", "config.json");
	if (existsSync(config)) {
		const port = (
			JSON.parse(readFileSync(config, "utf8")) as { serve?: { port?: number } }
		).serve?.port;
		if (port === OWNER_PORT) {
			throw new Error(`${config} sets port ${OWNER_PORT}, the owner's`);
		}
	}
	if (!existsSync(CLI)) throw new Error(`no ${CLI}: run pnpm build first`);
}

/** The case's work clone of `repo` and what is done in it. */
class Clone {
	readonly dir: string;
	readonly #repo: string;
	readonly #index: string;

	constructor(repo: string) {
		this.#repo = assertPlayground(repo);
		this.dir = mkdtempSync(join(tmpdir(), "crb-gallery-case-"));
		this.#index = join(this.dir, "case-index");
		log(`cloning ${repo}`);
		execFileSync(
			"git",
			[
				"clone",
				"--quiet",
				"--bare",
				"--filter=blob:none",
				`https://github.com/${repo}.git`,
				join(this.dir, "repo.git"),
			],
			{ stdio: ["ignore", "ignore", "inherit"] },
		);
	}

	git(args: string[], env: NodeJS.ProcessEnv = {}, input?: string): string {
		return execFileSync("git", args, {
			cwd: join(this.dir, "repo.git"),
			encoding: "utf8",
			env: { ...process.env, ...env },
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
		return this.git(["commit-tree", tree, "-p", parent, "-m", c.message], {
			GIT_AUTHOR_NAME: "Gallery Author",
			GIT_AUTHOR_EMAIL: "gallery@example.com",
			GIT_COMMITTER_NAME: "Gallery Author",
			GIT_COMMITTER_EMAIL: "gallery@example.com",
			GIT_AUTHOR_DATE: c.date,
			GIT_COMMITTER_DATE: c.date,
		});
	}

	chain(parent: string, commits: readonly PlannedCommit[]): string {
		return commits.reduce((at, c) => this.commit(at, c), parent);
	}

	/** Force-pushes `ref`s (sha to branch) together. */
	push(refs: Record<string, string>) {
		assertPlayground(this.#repo);
		this.git([
			"push",
			"--quiet",
			"--force",
			"--atomic",
			"origin",
			...Object.entries(refs).map(
				([branch, sha]) => `${sha}:refs/heads/${branch}`,
			),
		]);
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
		...(input === undefined ? {} : { input }),
	}).trim();
}

function openPr(repo: string, name: string): number | null {
	const out = execFileSync(
		"gh",
		[
			"pr",
			"list",
			"-R",
			repo,
			"--head",
			`case/${name}`,
			"--state",
			"open",
			"--json",
			"number",
		],
		{ encoding: "utf8" },
	);
	const prs = JSON.parse(out) as { number: number }[];
	return prs[0]?.number ?? null;
}

/** `crb <repo>#<pr>` against this worktree's server: the review. */
function crbOpen(repo: string, pr: number): CrbReview {
	const link = execFileSync("node", [CLI, `${repo}#${pr}`], {
		encoding: "utf8",
	}).trim();
	log(`review: ${link}`);
	return new CrbReview(link.split("\n").at(-1) ?? link, (l) => log(`  ${l}`));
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
	if (!values["dry-run"]) checkPrivateCrb();

	const clone = new Clone(repo);
	try {
		const root = clone.root();
		const shas = materialize(clone, root, all);
		const heads = shas.map((s) => s.head);
		const body = fillBody(def.body, heads);
		for (const p of plan) {
			const s = shas[p.patchset - 1] as { base: string; head: string };
			const how = p.rewrite ? "force-push" : "push";
			log(
				`PS${p.patchset}: ${how} ${s.head.slice(0, 7)}${p.baseMoved ? `, base moves to ${s.base.slice(0, 7)}` : ""}; ${p.marks.length} mark(s)`,
			);
		}
		if (values["dry-run"]) return;

		let pr = openPr(repo, def.name);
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
				pr = Number(url.split("/").at(-1));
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
				assertPlayground(repo);
				clone.git(["push", "--quiet", "origin", `${sha}:refs/heads/main`]);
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
