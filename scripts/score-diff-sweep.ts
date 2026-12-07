/**
 * Turns a directory of public PRs' file versions (scripts/pairing-corpus.mjs,
 * with `--ps1` for since views) into a diff corpus for `pnpm score-diff`
 * (CAR-450): a repository with one short history per PR (base → ps1 → head,
 * tagged `<lang>/<pr>/base`, `/ps1`, `/head`) and a corpus.json with, per
 * file, a full-diff case and, when the PR has a middle commit and the
 * file changed since it, two since-view cases (ps1 → head, every ps1 cluster marked, and none). No
 * expectations: a comparison of two builds leaves them to a human.
 *
 *   tsx scripts/score-diff-sweep.ts <corpus dir> [--out <dir>]
 *
 * Writes <out> (default <corpus dir>/score-diff): repo/ and corpus.json.
 * The data is other people's code: keep the directory out of this repo.
 */
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { DiffCase, DiffCorpus } from "./score-diff.js";

interface Meta {
	lang: string;
	repo: string;
	number: number;
	title?: string;
	files: { path: string; previous: string | null }[];
	ps1?: string;
}

const ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "corpus",
	GIT_AUTHOR_EMAIL: "corpus@example.com",
	GIT_COMMITTER_NAME: "corpus",
	GIT_COMMITTER_EMAIL: "corpus@example.com",
	GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
	GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function git(
	repo: string,
	args: string[],
	opts: { input?: Buffer | string; env?: NodeJS.ProcessEnv } = {},
): string {
	return execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: { ...ENV, ...opts.env },
		input: opts.input,
		maxBuffer: 64 * 1024 * 1024,
	}).trim();
}

/** A commit of `files` (path → bytes) on `parent`, without a checkout. */
function commit(
	repo: string,
	files: Map<string, Buffer>,
	message: string,
	parent?: string,
): string {
	const index = join(repo, `index-${process.pid}`);
	rmSync(index, { force: true });
	const env = { GIT_INDEX_FILE: index };
	for (const [path, bytes] of files) {
		const blob = git(repo, ["hash-object", "-w", "--stdin"], { input: bytes });
		git(
			repo,
			["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`],
			{ env },
		);
	}
	const tree = git(repo, ["write-tree"], { env });
	rmSync(index, { force: true });
	return git(repo, [
		"commit-tree",
		tree,
		...(parent ? ["-p", parent] : []),
		"-m",
		message,
	]);
}

/** Each PR's directory under `<corpus>/<lang>/`, with its meta. */
export function prDirs(corpus: string): { dir: string; meta: Meta }[] {
	const out: { dir: string; meta: Meta }[] = [];
	for (const lang of readdirSync(corpus, { withFileTypes: true })) {
		if (!lang.isDirectory()) continue;
		for (const pr of readdirSync(join(corpus, lang.name), {
			withFileTypes: true,
		})) {
			const dir = join(corpus, lang.name, pr.name);
			const meta = join(dir, "meta.json");
			if (pr.isDirectory() && existsSync(meta)) {
				out.push({ dir, meta: JSON.parse(readFileSync(meta, "utf8")) });
			}
		}
	}
	return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

/** Builds the repository and the corpus; returns the corpus. */
export function buildSweep(corpusDir: string, out: string): DiffCorpus {
	const repo = join(out, "repo");
	rmSync(repo, { recursive: true, force: true });
	mkdirSync(repo, { recursive: true });
	git(repo, ["init", "--quiet", "--bare"]);
	const cases: DiffCase[] = [];
	for (const { dir, meta } of prDirs(corpusDir)) {
		const slug = `${meta.lang}/${meta.repo.replace("/", "__")}__${meta.number}`;
		const read = (side: string, path: string) => {
			const file = join(dir, side, path);
			return existsSync(file) ? readFileSync(file) : undefined;
		};
		const base = new Map<string, Buffer>();
		const head = new Map<string, Buffer>();
		const ps1 = new Map<string, Buffer>();
		const withPs1 = new Set<string>();
		for (const f of meta.files) {
			const old = read("base", f.previous ?? f.path);
			const neu = read("head", f.path);
			if (!old || !neu) continue;
			base.set(f.previous ?? f.path, old);
			head.set(f.path, neu);
			const mid = meta.ps1 ? read("ps1", f.path) : undefined;
			if (mid) {
				ps1.set(f.path, mid);
				withPs1.add(f.path);
			}
		}
		if (head.size === 0) continue;
		const b = commit(repo, base, `${slug} base`);
		// A file not read at ps1 keeps its base there (and gets no since case).
		for (const [path, bytes] of base) {
			const now = meta.files.find((f) => (f.previous ?? f.path) === path)?.path;
			if (now !== undefined && !ps1.has(now)) ps1.set(path, bytes);
		}
		const p =
			withPs1.size > 0 ? commit(repo, ps1, `${slug} ps1`, b) : undefined;
		const h = commit(repo, head, `${slug} head`, p ?? b);
		git(repo, ["tag", `${slug}/base`, b]);
		git(repo, ["tag", `${slug}/head`, h]);
		if (p) git(repo, ["tag", `${slug}/ps1`, p]);
		const tags = [meta.lang, "sweep"];
		for (const path of head.keys()) {
			const at = `${slug}/${path}`;
			const common = {
				base: `${slug}/base`,
				head: `${slug}/head`,
				paths: [path],
				tags,
			};
			cases.push({ id: `${at}/full`, ...common, views: { diff: ["full"] } });
			// No since view where nothing changed since ps1.
			if (
				!p ||
				!withPs1.has(path) ||
				ps1.get(path)?.equals(head.get(path) as Buffer)
			)
				continue;
			for (const marks of ["all", "none"] as const) {
				cases.push({
					id: `${at}/since-${marks}`,
					...common,
					earlier: `${slug}/ps1`,
					marks,
					views: { diff: ["since"] },
				});
			}
		}
	}
	const corpus: DiffCorpus = { version: 1, repo: "repo", cases };
	writeFileSync(
		join(out, "corpus.json"),
		`${JSON.stringify(corpus, null, "\t")}\n`,
	);
	return corpus;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { out: { type: "string" } },
	});
	const [dir] = positionals;
	if (!dir) {
		console.error(
			"usage: tsx scripts/score-diff-sweep.ts <corpus dir> [--out <dir>]",
		);
		process.exit(2);
	}
	const out = resolve(values.out ?? join(dir, "score-diff"));
	mkdirSync(out, { recursive: true });
	const corpus = buildSweep(resolve(dir), out);
	const since = corpus.cases.filter((c) => c.earlier).length;
	console.log(
		`${out}: ${corpus.cases.length} case(s), ${corpus.cases.length - since} full, ${since} since`,
	);
}
