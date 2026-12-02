import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureGit } from "./trace-run";

/**
 * Test and hook timeouts for test files that run git and the fake gh. Each
 * test spawns real processes: seconds of work on a machine running several
 * suites at once, past vitest's 5 s default though nothing is wrong. A hang
 * still fails, later.
 */
export const GIT_TEST_TIMEOUTS = { testTimeout: 30_000, hookTimeout: 30_000 };

export interface FixtureCommit {
	message: string;
	files: Record<string, string>;
	/** Paths to delete. */
	delete?: string[];
	/** Old path to new path. Applied before `files`, so edits can follow. */
	rename?: Record<string, string>;
	chmod?: Record<string, "755" | "644">;
	binary?: Record<string, Uint8Array>;
	/** Path to commit SHA, recorded as a gitlink (mode 160000). */
	submodule?: Record<string, string>;
	/** Path to link target, recorded as a symlink (mode 120000; any OS). */
	symlink?: Record<string, string>;
	/** Author and committer date (ISO); now by default. */
	date?: string;
}

export interface GitFixture {
	path: string;
	/** Commit SHAs, in the order they were created. */
	shas: string[];
	cleanup: () => void;
}

/**
 * process.env without any GIT_* variable (GIT_DIR, GIT_INDEX_FILE,
 * GIT_WORK_TREE... leak in when tests run from a git hook) and without the
 * user's global and system git config. Fixture repos set their own identity.
 */
export function testGitEnv(
	extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith("GIT_")) env[key] = value;
	}
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		...extra,
	};
}

/** Creates a throwaway git repository with the given commits. */
export function createGitFixture(commits: FixtureCommit[]): GitFixture {
	const path = mkdtempSync(join(tmpdir(), "carbonless-fixture-"));
	const git = (...args: string[]) =>
		fixtureGit(args, () =>
			execFileSync("git", args, {
				cwd: path,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim(),
		);

	git("init", "--quiet", "--initial-branch=main");
	git("config", "user.name", "Fixture Author");
	git("config", "user.email", "fixture@example.com");
	git("config", "commit.gpgsign", "false");

	const write = (name: string, content: string | Uint8Array) => {
		mkdirSync(dirname(join(path, name)), { recursive: true });
		writeFileSync(join(path, name), content);
	};

	const shas = commits.map((commit) => {
		for (const name of commit.delete ?? []) {
			rmSync(join(path, name), { force: true });
		}
		for (const [from, to] of Object.entries(commit.rename ?? {})) {
			mkdirSync(dirname(join(path, to)), { recursive: true });
			renameSync(join(path, from), join(path, to));
		}
		for (const [name, content] of Object.entries(commit.files)) {
			write(name, content);
		}
		for (const [name, content] of Object.entries(commit.binary ?? {})) {
			write(name, content);
		}
		for (const [name, mode] of Object.entries(commit.chmod ?? {})) {
			chmodSync(join(path, name), mode === "755" ? 0o755 : 0o644);
		}
		git("add", "--all");
		for (const [name, sha] of Object.entries(commit.submodule ?? {})) {
			git("update-index", "--add", "--cacheinfo", `160000,${sha},${name}`);
		}
		for (const [name, target] of Object.entries(commit.symlink ?? {})) {
			const oid = fixtureGit(["hash-object", "-w", "--stdin"], () =>
				execFileSync("git", ["hash-object", "-w", "--stdin"], {
					cwd: path,
					input: target,
					encoding: "utf8",
					env: testGitEnv(),
				}).trim(),
			);
			git("update-index", "--add", "--cacheinfo", `120000,${oid},${name}`);
			// Not on disk: a later commit's `add --all` mustn't drop it.
			git("update-index", "--skip-worktree", name);
		}
		const commitArgs = [
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			commit.message,
		];
		fixtureGit(commitArgs, () =>
			execFileSync("git", commitArgs, {
				cwd: path,
				env: testGitEnv(
					commit.date
						? { GIT_AUTHOR_DATE: commit.date, GIT_COMMITTER_DATE: commit.date }
						: {},
				),
			}),
		);
		return git("rev-parse", "HEAD");
	});

	return {
		path,
		shas,
		cleanup: () => rmSync(path, { recursive: true, force: true }),
	};
}

/** Creates an empty throwaway bare repository, like carbonless's private clone. */
export function createBareRepo(): { path: string; cleanup: () => void } {
	const path = mkdtempSync(join(tmpdir(), "carbonless-bare-"));
	execFileSync("git", ["init", "--quiet", "--bare", path], {
		env: testGitEnv(),
	});
	return {
		path,
		cleanup: () => rmSync(path, { recursive: true, force: true }),
	};
}
