import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../test/git-fixture";
import { checkCiPassed } from "./ci-passed.mjs";
import { rcMoveTo } from "./rc-fixup.mjs";
import { parsePromoteArgs, releaseStatus } from "./release-cli.js";
import {
	ageOf,
	type DependabotAlert,
	type DependabotPull,
	dependabotState,
	dependabotStatus,
	skipReason,
	summaryText,
} from "./release-dependabot.js";
import {
	bump,
	checkRcPublish,
	compareVersions,
	finishPlan,
	type Io,
	MIN_NPM,
	mergeOk,
	newestTag,
	next,
	nextRc,
	notesLines,
	type PublishIo,
	parseManifest,
	parseTag,
	parseVersion,
	previousRelease,
	promote,
	publishRelease,
	type RunResult,
	rcBehindLatest,
	rcToPublish,
	resolvePromote,
	stagedIds,
	status,
	tagNames,
	tarballDigests,
	withVersion,
} from "./release-lib.js";
import { withdraw, withdrawnStatus } from "./release-withdraw.js";

const v = (text: string) => {
	const parsed = parseVersion(text);
	if (!parsed) throw new Error(text);
	return parsed;
};

describe("version math", () => {
	it("parses releases, RCs and their tags; nothing else", () => {
		expect(parseVersion("0.1.0")).toEqual({ major: 0, minor: 1, patch: 0 });
		expect(parseVersion("1.2.3-rc.10")).toEqual({
			major: 1,
			minor: 2,
			patch: 3,
			rc: 10,
		});
		expect(parseTag("v0.1.0-rc.1")).toEqual(v("0.1.0-rc.1"));
		expect(parseTag("refs/tags/v2.0.0")).toEqual(v("2.0.0"));
		for (const bad of ["0.1", "01.0.0", "0.1.0-beta.1", "0.1.0-rc", "x"]) {
			expect(parseVersion(bad)).toBeNull();
		}
		expect(parseTag("0.1.0")).toBeNull();
		expect(parseTag("vnext")).toBeNull();
	});

	it("orders an RC before its release, numerically", () => {
		const sorted = ["0.2.0", "0.1.0", "0.2.0-rc.10", "0.2.0-rc.2", "0.10.0"]
			.map(v)
			.sort(compareVersions);
		expect(sorted).toEqual(
			["0.1.0", "0.2.0-rc.2", "0.2.0-rc.10", "0.2.0", "0.10.0"].map(v),
		);
	});

	it("the next RC is one past the highest of the tags and npm, for that release only", () => {
		expect(nextRc(v("0.1.0"), [], [])).toEqual(v("0.1.0-rc.1"));
		expect(
			nextRc(v("0.1.0"), ["v0.1.0-rc.1", "v0.1.0-rc.3", "v0.0.9-rc.7"], []),
		).toEqual(v("0.1.0-rc.4"));
		// npm saw rc.5 even though its tag is gone: never reuse it.
		expect(
			nextRc(
				v("0.1.0"),
				["v0.1.0-rc.3"],
				["0.1.0-rc.5", "0.1.0", "0.2.0-rc.9"],
			),
		).toEqual(v("0.1.0-rc.6"));
		expect(() => nextRc(v("0.1.0-rc.1"), [], [])).toThrow(/next release/);
	});

	it("bumps a release", () => {
		expect(bump(v("1.2.3"), "patch")).toEqual(v("1.2.4"));
		expect(bump(v("1.2.3"), "minor")).toEqual(v("1.3.0"));
		expect(bump(v("1.2.3"), "major")).toEqual(v("2.0.0"));
	});

	it("finds the newest RC or release tag, and the release before one", () => {
		const tags = ["v0.1.0", "v0.2.0-rc.2", "v0.2.0-rc.10", "junk", "v0.1.1"];
		expect(newestTag(tags, true)?.tag).toBe("v0.2.0-rc.10");
		expect(newestTag(tags, false)?.tag).toBe("v0.1.1");
		expect(newestTag([], true)).toBeNull();
		expect(previousRelease(tags, v("0.2.0"))).toBe("v0.1.1");
		expect(previousRelease(tags, v("0.1.0"))).toBeNull();
	});

	it("reads tag names from ls-remote and tag -l", () => {
		expect(
			tagNames("abc\trefs/tags/v0.1.0-rc.1\ndef\trefs/tags/v0.1.0^{}\n"),
		).toEqual(["v0.1.0-rc.1", "v0.1.0"]);
		expect(tagNames("v1.0.0\nv1.1.0\n")).toEqual(["v1.0.0", "v1.1.0"]);
	});

	it("sets package.json's version and keeps its formatting", () => {
		const pkg =
			'{\n\t"name": "x",\n\t"version": "0.1.0-rc.1",\n\t"dependencies": {\n\t\t"version": "1"\n\t}\n}\n';
		expect(withVersion(pkg, "0.2.0")).toBe(
			pkg.replace('"0.1.0-rc.1"', '"0.2.0"'),
		);
		expect(() => withVersion("{}", "1.0.0")).toThrow();
	});
});

/** A runner answering from handlers keyed by "cmd arg1 arg2…" prefixes. */
function fakeIo(
	handlers: Record<
		string,
		| Partial<RunResult>
		| string
		| ((args: string[], opts?: { cwd?: string }) => Partial<RunResult> | string)
	>,
) {
	const calls: string[] = [];
	const lines: string[] = [];
	// A full checkout with nothing in package.json's history, and RC tags on
	// master, unless a test says otherwise.
	const defaults: typeof handlers = {
		"git rev-parse --is-shallow-repository": "false\n",
		"git log -p": "",
		"git merge-base --is-ancestor": "",
		"gh api repos/owner/repo/compare/": "ahead\n",
		"git status --porcelain": "",
		"git diff --quiet origin/master": "",
		// No open Dependabot PR or alert (CAR-611).
		"gh pr list --repo owner/repo --author app/dependabot": "[]",
		"gh api --paginate --slurp repos/owner/repo/dependabot/alerts?state=open":
			"[[]]",
	};
	const io: Io = {
		repo: "owner/repo",
		log: (line) => lines.push(line),
		now: () => new Date("2026-11-04T10:00:00Z"),
		sleep: async () => {},
		run: async (cmd, args, opts) => {
			const line = [cmd, ...args].join(" ");
			calls.push(line);
			const pick = (from: typeof handlers) =>
				Object.keys(from)
					.filter((k) => line.startsWith(k))
					.sort((a, b) => b.length - a.length)[0];
			const own = pick(handlers);
			const fallback = own === undefined ? pick(defaults) : undefined;
			if (own === undefined && fallback === undefined) {
				return { code: 127, stdout: "", stderr: `unexpected: ${line}` };
			}
			const handler =
				(own !== undefined ? handlers[own] : defaults[fallback ?? ""]) ?? "";
			const out =
				typeof handler === "function" ? handler([...args], opts) : handler;
			return typeof out === "string"
				? { code: 0, stdout: out, stderr: "" }
				: { code: 0, stdout: "", stderr: "", ...out };
		},
	};
	return { io, calls, lines };
}

/** merge-ok's release-notes check and promote's, passed (their own tests: release-notes.test.ts). */
const NO_NOTES = async () => "not checked here";
const NO_CHECK = async () => undefined;
const lsRemote = (...tags: string[]) =>
	tags.map((t, i) => `${String(i).repeat(40)}\trefs/tags/${t}`).join("\n");
const npmView = (distTags: Record<string, string>, versions: string[]) =>
	JSON.stringify({ "dist-tags": distTags, versions });
const NPM_404 = {
	code: 1,
	stderr:
		"npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/carbonless-review",
};
/** A PR to master as GitHub's REST API answers it. */
const pullOf = (number: number, ref: string, repo = "owner/repo") => ({
	number,
	title: ref.startsWith("next/") ? `next: ${ref.slice(5)}` : `pr ${number}`,
	html_url: `https://github.com/owner/repo/pull/${number}`,
	base: { ref: "master" },
	head: { ref, repo: { full_name: repo } },
});
const contents = (version: string) =>
	Buffer.from(JSON.stringify({ name: "carbonless-review", version })).toString(
		"base64",
	);

describe("workflow steps", () => {
	it("the first push publishes the RC after the interim ones, flagged as the first publish", async () => {
		const { io } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.1"),
			"npm view": NPM_404,
		});
		expect(await rcToPublish(io, "0.1.0")).toEqual({
			version: "0.1.0-rc.2",
			firstPublish: true,
			blocked: null,
		});
	});

	it("the RC after the flip skips the interim RCs set in package.json by hand, whose tags never reached origin", async () => {
		// master's package.json went 0.1.0-rc.1 … 0.1.0-rc.4, then 0.1.0 (the flip);
		// only v0.1.0-rc.1 is on origin.
		const history = [
			'-\t"version": "0.1.0-rc.4",',
			'+\t"version": "0.1.0",',
			'-\t"version": "0.1.0-rc.3",',
			'+\t"version": "0.1.0-rc.4",',
			'+\t"version": "0.1.0-rc.1",',
			'+  "version": "0.2.0-rc.9",',
		].join("\n");
		const { io, calls } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.1"),
			"npm view": NPM_404,
			"git log -p": history,
		});
		expect((await rcToPublish(io, "0.1.0")).version).toBe("0.1.0-rc.5");
		expect(calls).toContain("git log -p --format= HEAD -- package.json");
		// Another release's RCs don't count.
		expect((await rcToPublish(io, "0.3.0")).version).toBe("0.3.0-rc.1");
	});

	it("later pushes count npm's versions too", async () => {
		const { io } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0", "v0.2.0-rc.1"),
			"npm view": npmView({ latest: "0.1.0", rc: "0.2.0-rc.2" }, [
				"0.1.0",
				"0.2.0-rc.2",
			]),
		});
		expect(await rcToPublish(io, "0.2.0")).toEqual({
			version: "0.2.0-rc.3",
			firstPublish: false,
			blocked: null,
		});
		await expect(rcToPublish(io, "0.2.0-rc.1")).rejects.toThrow(/X\.Y\.Z/);
	});

	it("no RC of a version that is released: rc would move backwards", async () => {
		// promote published 0.1.0; master stays at 0.1.0 until "next: 0.2.0" merges.
		const byNpm = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.4"),
			"npm view": npmView({ latest: "0.1.0", rc: "0.1.0" }, [
				"0.1.0-rc.4",
				"0.1.0",
			]),
		});
		const r = await rcToPublish(byNpm.io, "0.1.0");
		expect(r.blocked).toMatch(/0\.1\.0 is released.*"next" PR/);
		// Its tag alone is enough (npm's view may lag a publish).
		const byTag = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.4", "v0.1.0"),
			"npm view": npmView({ latest: "0.0.9", rc: "0.1.0-rc.4" }, [
				"0.0.9",
				"0.1.0-rc.4",
			]),
		});
		expect((await rcToPublish(byTag.io, "0.1.0")).blocked).not.toBeNull();
		expect((await rcToPublish(byTag.io, "0.2.0")).blocked).toBeNull();
	});

	it("package.json's history must be whole: a shallow checkout or a git error fails, never undercounts", async () => {
		const shallow = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.1"),
			"npm view": NPM_404,
			"git rev-parse --is-shallow-repository": "true\n",
		});
		await expect(rcToPublish(shallow.io, "0.1.0")).rejects.toThrow(/shallow/);
		const broken = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.1"),
			"npm view": NPM_404,
			"git log -p": { code: 128, stderr: "fatal: bad revision" },
		});
		await expect(rcToPublish(broken.io, "0.1.0")).rejects.toThrow(
			/git log -p .* failed \(128\): fatal: bad revision/,
		);
	});

	it("an RC run publishes only an X.Y.Z-rc.N, only to rc", () => {
		expect(() => checkRcPublish("0.2.0-rc.3", "rc")).not.toThrow();
		for (const bad of [
			"0.2.0",
			"0.2.0-rc.3 ",
			"0.2.0-beta.1",
			"x",
			"0.2.0-rc.03",
		]) {
			expect(() => checkRcPublish(bad, "rc")).toThrow(/refusing/);
		}
		expect(() => checkRcPublish("0.2.0-rc.3", "latest")).toThrow(/rc only/);
		const wf = readFileSync(
			join(import.meta.dirname, "../.github/workflows/release.yml"),
			"utf8",
		);
		// In the build (the version and its tarball), and again right before
		// the publish, in the job that has no dependency code.
		expect(wf).toContain(
			'pnpm exec tsx scripts/release.ts ci:check-publish rc "$VERSION"',
		);
		const guard = wf.indexOf(
			'[[ "$VERSION" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+-rc\\.[0-9]+$ ]]',
		);
		expect(guard).toBeGreaterThan(-1);
		expect(guard).toBeLessThan(wf.indexOf("npm publish"));
		expect(wf).toContain('npm publish "$TGZ" --tag rc --access public\n');
	});

	it("the workflows' steps read the checkout's tags, never origin", async () => {
		const { io, calls } = fakeIo({
			"git tag -l": "v0.1.0-rc.1\nv0.1.0-rc.7\n",
			"npm view": NPM_404,
		});
		io.tags = "local";
		expect((await rcToPublish(io, "0.1.0")).version).toBe("0.1.0-rc.8");
		expect(calls.some((c) => c.startsWith("git ls-remote"))).toBe(false);
		expect(calls).toContain(
			"npm view carbonless-review dist-tags versions --json --prefer-online",
		);
	});

	it("rc's fix-up runs without dependencies, and refuses a bad version before asking npm", () => {
		expect(rcMoveTo({ latest: "0.2.0", rc: "0.2.0-rc.3" }, undefined)).toBe(
			"0.2.0",
		);
		expect(
			rcMoveTo({ latest: "0.2.0", rc: "0.3.0-rc.1" }, undefined),
		).toBeNull();
		expect(rcMoveTo(null, "0.1.0")).toBe("0.1.0");
		const r = (() => {
			try {
				execFileSync(
					process.execPath,
					[join(import.meta.dirname, "rc-fixup.mjs"), "1.0"],
					{
						stdio: "pipe",
						env: { ...process.env, PATH: "/nonexistent" },
					},
				);
				return 0;
			} catch (error) {
				return (error as { status?: number }).status;
			}
		})();
		expect(r).toBe(2);
	});

	it("rc is never left behind latest", () => {
		const state = (distTags: Record<string, string>) => ({
			distTags,
			versions: [],
		});
		expect(rcBehindLatest(null)).toBeNull();
		expect(rcBehindLatest(state({ latest: "0.1.0" }))).toBe("0.1.0");
		expect(rcBehindLatest(state({ latest: "0.1.0", rc: "0.1.0-rc.9" }))).toBe(
			"0.1.0",
		);
		expect(rcBehindLatest(state({ latest: "0.1.0", rc: "0.1.0" }))).toBeNull();
		expect(
			rcBehindLatest(state({ latest: "0.1.0", rc: "0.2.0-rc.1" })),
		).toBeNull();
	});

	it("rc's floor is what this run published, whatever a stale read says", () => {
		const state = (distTags: Record<string, string>) => ({
			distTags,
			versions: [],
		});
		// Promote's first publish, read back as a 404.
		expect(rcBehindLatest(null, "0.1.0")).toBe("0.1.0");
		// Promote of 0.2.0, latest not updated yet.
		expect(
			rcBehindLatest(state({ latest: "0.1.0", rc: "0.2.0-rc.3" }), "0.2.0"),
		).toBe("0.2.0");
		// publish-rc's read misses its own 0.2.0-rc.1: rc is not moved back to 0.1.0.
		expect(
			rcBehindLatest(state({ latest: "0.1.0", rc: "0.1.0" }), "0.2.0-rc.1"),
		).toBe("0.2.0-rc.1");
		expect(
			rcBehindLatest(state({ latest: "0.1.0", rc: "0.1.0" }), "0.2.0-rc.1"),
		).not.toBe("0.1.0");
		// A release that landed meanwhile still wins over this run's RC.
		expect(
			rcBehindLatest(
				state({ latest: "0.1.0", rc: "0.1.0-rc.5" }),
				"0.1.0-rc.5",
			),
		).toBe("0.1.0");
		// rc already on (or past) the floor: nothing to do.
		expect(
			rcBehindLatest(
				state({ latest: "0.1.0", rc: "0.2.0-rc.1" }),
				"0.2.0-rc.1",
			),
		).toBeNull();
	});

	it("promote refuses a release that isn't newer than latest", async () => {
		const { io } = fakeIo({
			"git ls-remote": lsRemote("v0.1.1-rc.1", "v0.2.0"),
			"npm view": npmView({ latest: "0.2.0" }, ["0.2.0"]),
		});
		await expect(resolvePromote(io, "v0.1.1-rc.1")).rejects.toThrow(
			/0\.1\.1 is not newer than latest \(0\.2\.0\)/,
		);
	});

	it("an npm failure other than 404 fails, never passes for a first publish", async () => {
		const { io } = fakeIo({
			"git ls-remote": lsRemote(),
			"npm view": { code: 1, stderr: "npm error code ETIMEDOUT" },
		});
		await expect(rcToPublish(io, "0.1.0")).rejects.toThrow(/ETIMEDOUT/);
	});

	it("promote plans the newest RC by default", async () => {
		const { io } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.2", "v0.1.0-rc.10"),
			"npm view": NPM_404,
		});
		expect(await resolvePromote(io, "")).toEqual({
			tag: "v0.1.0-rc.10",
			release: "0.1.0",
		});
		expect(await resolvePromote(io, "v0.1.0-rc.2")).toMatchObject({
			release: "0.1.0",
		});
		await expect(resolvePromote(io, "v0.1.0-rc.3")).rejects.toThrow(
			/not on origin/,
		);
		await expect(resolvePromote(io, "v0.1.0")).rejects.toThrow(/not an RC/);
	});

	it("promote refuses an RC tag whose commit isn't on master", async () => {
		// People: GitHub's compare of the tag and master.
		const people = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.4", "v0.1.0-rc.9"),
			"npm view": NPM_404,
			"gh api repos/owner/repo/compare/v0.1.0-rc.9...master": "diverged\n",
		});
		await expect(resolvePromote(people.io, "")).rejects.toThrow(
			"v0.1.0-rc.9 is not on master",
		);
		expect(people.calls).toContain(
			"gh api repos/owner/repo/compare/v0.1.0-rc.9...master --jq .status",
		);
		// The workflow: its master checkout's history.
		const ci = fakeIo({
			"git tag -l": "v0.1.0-rc.4\nv0.1.0-rc.9\n",
			"npm view": NPM_404,
			"git merge-base --is-ancestor refs/tags/v0.1.0-rc.9": { code: 1 },
		});
		ci.io.tags = "local";
		await expect(resolvePromote(ci.io, "")).rejects.toThrow("is not on master");
		expect(await resolvePromote(ci.io, "v0.1.0-rc.4")).toEqual({
			tag: "v0.1.0-rc.4",
			release: "0.1.0",
		});
		expect(ci.calls).toContain(
			"git merge-base --is-ancestor refs/tags/v0.1.0-rc.4^{commit} HEAD",
		);
	});

	it("promote refuses a release that exists; an older RC whose release doesn't is fine", async () => {
		const done = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.2", "v0.1.0"),
			"npm view": npmView({ latest: "0.1.0" }, ["0.1.0"]),
		});
		await expect(resolvePromote(done.io, "v0.1.0-rc.2")).rejects.toThrow(
			/already released/,
		);
		const newer = fakeIo({
			"git ls-remote": lsRemote("v0.1.0", "v0.1.1-rc.1", "v0.2.0-rc.1"),
			"npm view": npmView({ latest: "0.1.0", rc: "0.2.0-rc.1" }, [
				"0.1.0",
				"0.2.0-rc.1",
			]),
		});
		expect(await resolvePromote(newer.io, "v0.1.1-rc.1")).toEqual({
			tag: "v0.1.1-rc.1",
			release: "0.1.1",
		});
	});
});

describe("promote: CI passed on the RC's commit", () => {
	const SHA = "c".repeat(40);
	const REPO = "owner/repo";
	const run = (over: Record<string, unknown> = {}) => ({
		id: 41,
		path: ".github/workflows/ci.yml",
		event: "push",
		head_branch: "master",
		head_sha: SHA,
		head_repository: { full_name: REPO },
		status: "completed",
		conclusion: "success",
		run_attempt: 1,
		...over,
	});
	const check = (...runs: Record<string, unknown>[]) =>
		checkCiPassed(JSON.stringify({ workflow_runs: runs }), SHA, REPO);

	it("passes on a successful push run of ci.yml on master at exactly the sha", () => {
		expect(check(run())).toBe(`CI passed on ${SHA} (run 41)`);
	});

	it("a failed attempt re-run green counts (the API lists the latest attempt)", () => {
		expect(check(run({ run_attempt: 2 }))).toBe(
			`CI passed on ${SHA} (run 41 attempt 2)`,
		);
		// Or a failed run next to one that passed.
		expect(check(run({ id: 40, conclusion: "failure" }), run())).toContain(
			"(run 41)",
		);
	});

	it("fails when CI failed, naming the run and its conclusion", () => {
		for (const conclusion of ["failure", "cancelled", "timed_out", null]) {
			expect(() => check(run({ conclusion }))).toThrow(
				`CI did not pass on ${SHA} (run 41: ${conclusion})`,
			);
		}
	});

	it("fails while CI is still running", () => {
		for (const status of ["in_progress", "queued", "waiting"]) {
			expect(() => check(run({ status, conclusion: null }))).toThrow(
				`CI is still running on ${SHA} (run 41: ${status})`,
			);
		}
	});

	it("fails with no run at all, or none that is CI on a push to master at this sha", () => {
		const none = `CI has no run for a push to master at ${SHA}`;
		expect(() => check()).toThrow(none);
		for (const other of [
			// A pull request's run (a fork's branch may be called master).
			{ event: "pull_request" },
			{ event: "workflow_dispatch" },
			// Another commit: the API's filter is not trusted.
			{ head_sha: "d".repeat(40) },
			// A tag push, another branch, another workflow, a fork.
			{ head_branch: "v0.1.0-rc.1" },
			{ head_branch: "try" },
			{ path: ".github/workflows/release.yml" },
			{ head_repository: { full_name: "fork/repo" } },
			{ head_repository: null },
		]) {
			expect(() => check(run(other)), JSON.stringify(other)).toThrow(none);
		}
		// Another workflow green and this one failed is not a pass.
		expect(() =>
			check(
				run({ path: ".github/workflows/release.yml" }),
				run({ conclusion: "failure" }),
			),
		).toThrow("CI did not pass");
	});

	it("refuses what isn't a runs listing or a commit", () => {
		expect(() => checkCiPassed("{}", SHA, REPO)).toThrow(
			"not a list of workflow runs",
		);
		expect(() => checkCiPassed("<html>", SHA, REPO)).toThrow();
		expect(() =>
			checkCiPassed(JSON.stringify({ workflow_runs: [] }), "HEAD", REPO),
		).toThrow("not a commit: HEAD");
	});

	it("runs as the workflow runs it: plain node, no dependencies, the repository from the environment", () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-ci-passed-"));
		try {
			const file = join(dir, "runs.json");
			const cli = (
				runs: Record<string, unknown>[],
				env: Record<string, string> = { GITHUB_REPOSITORY: REPO },
			) => {
				writeFileSync(file, JSON.stringify({ workflow_runs: runs }));
				try {
					const out = execFileSync(
						process.execPath,
						[join(import.meta.dirname, "ci-passed.mjs"), SHA, file],
						{
							encoding: "utf8",
							stdio: "pipe",
							env: { PATH: process.env.PATH, ...env },
						},
					);
					return { code: 0, out };
				} catch (error) {
					const e = error as { status: number; stderr: string };
					return { code: e.status, out: e.stderr };
				}
			};
			expect(cli([run()])).toEqual({
				code: 0,
				out: `CI passed on ${SHA} (run 41)\n`,
			});
			expect(cli([run({ conclusion: "failure" })])).toEqual({
				code: 1,
				out: `error: CI did not pass on ${SHA} (run 41: failure): re-run it, or promote another RC\n`,
			});
			// Another repository's run doesn't count.
			expect(cli([run()], { GITHUB_REPOSITORY: "fork/repo" }).code).toBe(1);
			expect(cli([run()], {}).code).toBe(2);
			// Run through a symlinked directory or file, it still judges: no
			// run at all fails, never exits 0 having checked nothing.
			const linkedDir = join(dir, "linked");
			symlinkSync(import.meta.dirname, linkedDir, "dir");
			const linkedFile = join(dir, "ci-passed-link.mjs");
			symlinkSync(join(import.meta.dirname, "ci-passed.mjs"), linkedFile);
			writeFileSync(file, JSON.stringify({ workflow_runs: [] }));
			for (const script of [join(linkedDir, "ci-passed.mjs"), linkedFile]) {
				let code = 0;
				let stderr = "";
				try {
					execFileSync(process.execPath, [script, SHA, file], {
						encoding: "utf8",
						stdio: "pipe",
						env: { PATH: process.env.PATH, GITHUB_REPOSITORY: REPO },
					});
				} catch (error) {
					const e = error as { status: number; stderr: string };
					code = e.status;
					stderr = e.stderr;
				}
				expect(code, script).toBe(1);
				expect(stderr, script).toContain("CI has no run for a push to master");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		// Node built-ins only.
		const source = readFileSync(
			join(import.meta.dirname, "ci-passed.mjs"),
			"utf8",
		);
		expect(source.match(/^import .* from "([^"]+)";$/gm)).toEqual([
			'import { readFileSync, realpathSync } from "node:fs";',
			'import { fileURLToPath } from "node:url";',
		]);
	});
});

describe("pnpm release", () => {
	it("status shows master's next version, both channels and the next RC", async () => {
		const { io, lines } = fakeIo({
			"gh api repos/owner/repo/contents/package.json?ref=master":
				contents("0.2.0"),
			"git ls-remote": lsRemote("v0.1.0-rc.4", "v0.1.0", "v0.2.0-rc.1"),
			"npm view": npmView({ latest: "0.1.0", rc: "0.2.0-rc.1" }, [
				"0.1.0",
				"0.2.0-rc.1",
			]),
		});
		await status(io);
		expect(lines).toEqual([
			"master:  next release 0.2.0",
			"rc:      npm 0.2.0-rc.1, newest tag v0.2.0-rc.1",
			"latest:  npm 0.1.0, newest tag v0.1.0",
			"next merge to master publishes 0.2.0-rc.2 on rc",
		]);
	});

	it("status says what publish-rc will do: the first publish only tags, after the interim RCs in origin/master's history", async () => {
		const { io, lines, calls } = fakeIo({
			"gh api": contents("0.1.0"),
			"git ls-remote": lsRemote("v0.1.0-rc.1"),
			"npm view": NPM_404,
			"git log -p": '+\t"version": "0.1.0",\n-\t"version": "0.1.0-rc.4",',
		});
		await status(io);
		expect(lines).toContain("npm:     carbonless-review is not published yet");
		expect(lines).toContain(
			"next merge to master tags v0.1.0-rc.5 only: carbonless-review is not on npm yet, its first version is a release (pnpm release promote v0.1.0-rc.5)",
		);
		expect(calls).toContain(
			"git log -p --format= origin/master -- package.json",
		);
	});

	it("status says when a merge publishes nothing: the release is out, the next PR isn't merged", async () => {
		const { io, lines } = fakeIo({
			"gh api repos/owner/repo/contents": contents("0.1.0"),
			"gh api --paginate --slurp repos/owner/repo/pulls?state=open&base=master":
				JSON.stringify([[pullOf(9, "car-9-x"), pullOf(12, "next/0.2.0")]]),
			"git ls-remote": lsRemote("v0.1.0-rc.5", "v0.1.0"),
			"npm view": npmView({ latest: "0.1.0", rc: "0.1.0" }, ["0.1.0"]),
		});
		await status(io);
		expect(lines.at(-2)).toMatch(
			/^next merge to master publishes nothing: 0\.1\.0 is released/,
		);
		// The freeze (CAR-191): which PR must merge first.
		expect(lines.at(-1)).toBe(
			"frozen:  merge #12 next: 0.2.0 (https://github.com/owner/repo/pull/12) first",
		);
	});

	it("status shows no freeze while master's version isn't released, and doesn't list PRs", async () => {
		const { io, lines, calls } = fakeIo({
			"gh api repos/owner/repo/contents": contents("0.2.0"),
			"git ls-remote": lsRemote("v0.1.0", "v0.2.0-rc.1"),
			"npm view": npmView({ latest: "0.1.0", rc: "0.2.0-rc.1" }, ["0.1.0"]),
		});
		await status(io);
		expect(lines.some((l) => l.startsWith("frozen:"))).toBe(false);
		expect(calls.some((c) => c.includes("/pulls"))).toBe(false);
	});

	describe("merge-ok (CAR-191: the agents' merge path)", () => {
		const frozen = (
			extra: Record<string, string> = {},
			tags = lsRemote("v0.1.0-rc.5", "v0.1.0"),
		) =>
			fakeIo({
				"gh api repos/owner/repo/contents": contents("0.1.0"),
				"gh api --paginate --slurp repos/owner/repo/pulls?state=open&base=master":
					JSON.stringify([[pullOf(9, "car-9-x"), pullOf(12, "next/0.2.0")]]),
				"gh api repos/owner/repo/pulls/9": JSON.stringify(pullOf(9, "car-9-x")),
				"gh api repos/owner/repo/pulls/12": JSON.stringify(
					pullOf(12, "next/0.2.0"),
				),
				"git ls-remote": tags,
				"npm view": npmView({ latest: "0.1.0" }, ["0.1.0"]),
				...extra,
			});

		it("refuses any PR but the next PR while frozen, naming it", async () => {
			const { io } = frozen();
			await expect(mergeOk(io, "9", NO_NOTES)).rejects.toThrow(
				"frozen: 0.1.0 is released and master's version is still 0.1.0 (a merge now publishes no RC and misses the changelog): merge #12 next: 0.2.0 (https://github.com/owner/repo/pull/12) first. Run pnpm release merge-ok 9 again once it merges.",
			);
		});

		it("passes the next PR (by number, #number or URL) while frozen", async () => {
			for (const pr of ["12", "#12", "https://github.com/owner/repo/pull/12"]) {
				const { io, lines } = frozen();
				await mergeOk(io, pr, NO_NOTES);
				expect(lines.at(-1)).toMatch(/^ok: .*#12 is the "next" PR/);
			}
		});

		it("passes any PR once master's version moved on", async () => {
			const { io, lines } = frozen({
				"gh api repos/owner/repo/contents": contents("0.2.0"),
			});
			await mergeOk(io, "9", NO_NOTES);
			expect(lines.at(-1)).toBe(
				"ok: 0.2.0 is not released yet: merges to master are open",
			);
		});

		it("counts npm's version as released before the tag is pushed", async () => {
			const { io } = frozen({}, lsRemote("v0.1.0-rc.5"));
			await expect(mergeOk(io, "9", NO_NOTES)).rejects.toThrow(/^frozen: /);
		});

		it("with no open next PR, says to run release-finish again", async () => {
			const { io } = frozen({
				"gh api --paginate --slurp repos/owner/repo/pulls?state=open&base=master":
					JSON.stringify([[pullOf(9, "car-9-x")]]),
			});
			await expect(mergeOk(io, "9", NO_NOTES)).rejects.toThrow(
				/no "next" PR is open: run release-finish/,
			);
		});

		it("checks the PR's release notes once the freeze lets it through, and refuses when they're missing (CAR-192)", async () => {
			const seen: unknown[] = [];
			const { io, lines } = frozen({
				"gh api repos/owner/repo/contents": contents("0.2.0"),
			});
			await mergeOk(io, "9", async (pull) => {
				seen.push(pull);
				return "CAR-9: 1 note(s)";
			});
			expect(seen).toEqual([pullOf(9, "car-9-x")]);
			expect(lines.slice(-2)).toEqual([
				"notes: CAR-9: 1 note(s)",
				"ok: 0.2.0 is not released yet: merges to master are open",
			]);
			const refused = frozen({
				"gh api repos/owner/repo/contents": contents("0.2.0"),
			});
			await expect(
				mergeOk(refused.io, "9", async () => {
					throw new Error("#9 can't merge without its release notes");
				}),
			).rejects.toThrow("#9 can't merge without its release notes");
			expect(refused.lines.some((l) => l.startsWith("ok:"))).toBe(false);
			// Frozen: the freeze answers first, the notes aren't read.
			let asked = false;
			await expect(
				mergeOk(frozen().io, "9", async () => {
					asked = true;
					return "";
				}),
			).rejects.toThrow(/^frozen: /);
			expect(asked).toBe(false);
		});

		it("refuses what isn't a PR, or another repository's PR, asking nothing", async () => {
			const { io, calls } = frozen();
			await expect(mergeOk(io, "main", NO_NOTES)).rejects.toThrow(
				/not a PR number/,
			);
			await expect(
				mergeOk(io, "https://github.com/owner/other/pull/12", NO_NOTES),
			).rejects.toThrow(
				"not a PR of owner/repo: https://github.com/owner/other/pull/12",
			);
			expect(calls).toEqual([]);
		});
	});

	it("promote dispatches the workflow for the newest RC and prints the run's URL", async () => {
		const { io, calls, lines } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.2", "v0.1.0-rc.3"),
			"gh workflow run":
				"✓ Created workflow_dispatch event for release.yml at master\nhttps://github.com/owner/repo/actions/runs/42\n",
		});
		const url = await promote(io, undefined, "minor", NO_CHECK);
		expect(url).toBe("https://github.com/owner/repo/actions/runs/42");
		expect(calls).toContain(
			"gh workflow run release.yml --repo owner/repo --ref master -f mode=promote -f rc=v0.1.0-rc.3 -f next=minor",
		);
		expect(lines.at(-1)).toBe(url);
	});

	it("promote finds the run when gh doesn't print it", async () => {
		let polls = 0;
		const { io } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.2"),
			"gh workflow run": "",
			"gh run list": () =>
				++polls < 3
					? JSON.stringify([{ url: "old", createdAt: "2026-11-01T00:00:00Z" }])
					: JSON.stringify([
							{ url: "new", createdAt: "2026-11-04T10:00:01Z" },
							{ url: "old", createdAt: "2026-11-01T00:00:00Z" },
						]),
		});
		expect(await promote(io, "v0.1.0-rc.2", "patch", NO_CHECK)).toBe("new");
		expect(polls).toBe(3);
	});

	it("promote refuses what isn't an RC on origin, or is released, before dispatching", async () => {
		const { io, calls } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.2", "v0.1.0"),
		});
		await expect(promote(io, "v0.1.0-rc.2", "minor", NO_CHECK)).rejects.toThrow(
			/already released/,
		);
		await expect(promote(io, "v0.2.0-rc.1", "minor", NO_CHECK)).rejects.toThrow(
			/not on origin/,
		);
		await expect(promote(io, "main", "minor", NO_CHECK)).rejects.toThrow(
			/not an RC/,
		);
		expect(calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	});

	it("promote checks the release notes before dispatching, and a refusal dispatches nothing (CAR-192)", async () => {
		const { io, calls } = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.2", "v0.1.0-rc.3"),
			"gh workflow run": "https://github.com/owner/repo/actions/runs/42\n",
		});
		const checked: string[] = [];
		await promote(io, undefined, "minor", async (tag, release) => {
			checked.push(`${tag} ${release}`);
			expect(calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
			// CAR-242: the notes it collected go to the run as its input.
			return "H4sIAAAA+notes=";
		});
		expect(checked).toEqual(["v0.1.0-rc.3 0.1.0"]);
		expect(calls).toContain(
			"gh workflow run release.yml --repo owner/repo --ref master -f mode=promote -f rc=v0.1.0-rc.3 -f next=minor -f notes=H4sIAAAA+notes=",
		);
		const refused = fakeIo({
			"git ls-remote": lsRemote("v0.1.0-rc.3"),
		});
		await expect(
			promote(refused.io, undefined, "minor", async () => {
				throw new Error("release-notes/0.1.0.json doesn't cover CAR-1");
			}),
		).rejects.toThrow("doesn't cover CAR-1");
		expect(refused.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	});

	describe("open Dependabot PRs (CAR-611)", () => {
		const DEPENDABOT = "gh pr list --repo owner/repo --author app/dependabot";
		const ALERTS =
			"gh api --paginate --slurp repos/owner/repo/dependabot/alerts?state=open";
		const alert = (
			name: string,
			severity: string,
			fixed: string | null,
			created_at = "2026-11-01T10:00:00Z",
		): DependabotAlert => ({
			number: 1,
			created_at,
			security_vulnerability: {
				package: { ecosystem: "npm", name },
				severity,
				first_patched_version: fixed === null ? null : { identifier: fixed },
			},
		});
		const pull = (
			number: number,
			over: Partial<DependabotPull> = {},
		): DependabotPull => ({
			number,
			title: `Bump dep${number} from 1.0.0 to 1.0.1`,
			url: `https://github.com/owner/repo/pull/${number}`,
			createdAt: "2026-11-01T10:00:00Z",
			isDraft: false,
			mergeStateStatus: "CLEAN",
			mergeable: "MERGEABLE",
			statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
			...over,
		});
		const OPEN = JSON.stringify([
			pull(52, {
				createdAt: "2026-11-04T05:00:00Z",
				mergeStateStatus: "BEHIND",
				statusCheckRollup: [
					{ status: "COMPLETED", conclusion: "SUCCESS" },
					{ status: "IN_PROGRESS", conclusion: "" },
				],
			}),
			pull(47, {
				mergeable: "CONFLICTING",
				mergeStateStatus: "DIRTY",
				statusCheckRollup: [
					{ status: "COMPLETED", conclusion: "FAILURE" },
					{ state: "SUCCESS" },
				],
			}),
		]);

		it("promote asks gh only for Dependabot's open PRs and alerts, read-only, and goes on when there are none", async () => {
			const { io, calls } = fakeIo({
				"git ls-remote": lsRemote("v0.1.0-rc.3"),
				"gh workflow run": "https://github.com/owner/repo/actions/runs/42\n",
			});
			await promote(io, undefined, "minor", NO_CHECK);
			expect(calls).toContain(
				`${DEPENDABOT} --state open --limit 100 --json number,title,body,url,createdAt,isDraft,mergeStateStatus,mergeable,statusCheckRollup`,
			);
			expect(calls).toContain(
				"gh workflow run release.yml --repo owner/repo --ref master -f mode=promote -f rc=v0.1.0-rc.3 -f next=minor",
			);
			// Every page of the alerts. Nothing but the dispatch writes.
			expect(
				calls.filter(
					(c) => c.startsWith("gh") && !/^gh (pr list|workflow run) /.test(c),
				),
			).toEqual([`${ALERTS}&per_page=100`]);
		});

		it("promote refuses while any is open, listing each with its age and state, before the notes or the dispatch", async () => {
			const { io, calls } = fakeIo({
				"git ls-remote": lsRemote("v0.1.0-rc.3"),
				[DEPENDABOT]: OPEN,
			});
			let notesAsked = false;
			const error = await promote(io, undefined, "minor", async () => {
				notesAsked = true;
				return undefined;
			}).catch((e: Error) => e);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message.split("\n")).toEqual([
				"2 open Dependabot PRs on owner/repo:",
				"  #47 Bump dep47 from 1.0.0 to 1.0.1 (3d, checks red, conflicting)",
				"  #52 Bump dep52 from 1.0.0 to 1.0.1 (5h, checks running, behind master)",
				"See them through first (@dependabot rebase when behind or conflicting, CI green, pnpm release merge-ok <pr>, merge), then promote again.",
				'To promote anyway: --skip-dependabot "<why>".',
			]);
			expect(notesAsked).toBe(false);
			expect(calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
		});

		it("--skip-dependabot promotes anyway, with the reason and the PRs left open as the run's input", async () => {
			const { io, calls, lines } = fakeIo({
				"git ls-remote": lsRemote("v0.1.0-rc.3"),
				[DEPENDABOT]: OPEN,
				"gh workflow run": "https://github.com/owner/repo/actions/runs/42\n",
			});
			await promote(
				io,
				undefined,
				"minor",
				async () => "H4sIN",
				"vite 8 needs a migration",
			);
			expect(calls).toContain(
				"gh workflow run release.yml --repo owner/repo --ref master -f mode=promote -f rc=v0.1.0-rc.3 -f next=minor -f notes=H4sIN -f dependabot=#47, #52 left open: vite 8 needs a migration",
			);
			expect(lines[0]).toBe(
				"dependabot: promoting with #47, #52 left open: vite 8 needs a migration",
			);
		});

		it("a failed gh read refuses the promote: unknown is never none", async () => {
			const { io, calls } = fakeIo({
				"git ls-remote": lsRemote("v0.1.0-rc.3"),
				[DEPENDABOT]: { code: 1, stderr: "HTTP 502" },
			});
			await expect(promote(io, undefined, "minor", NO_CHECK)).rejects.toThrow(
				"HTTP 502",
			);
			expect(calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
		});

		it("status lists them; none says none; a failed read says unknown", async () => {
			const listed = fakeIo({ [DEPENDABOT]: OPEN });
			await dependabotStatus(listed.io);
			expect(listed.lines.slice(0, 3)).toEqual([
				"dependabot: 2 open PRs (see them through before promoting)",
				"  #47 Bump dep47 from 1.0.0 to 1.0.1 (3d, checks red, conflicting)",
				"  #52 Bump dep52 from 1.0.0 to 1.0.1 (5h, checks running, behind master)",
			]);
			const none = fakeIo({});
			await dependabotStatus(none.io);
			expect(none.lines).toEqual([
				"dependabot: no open PRs",
				"alerts:  none open",
			]);
			const failed = fakeIo({ [DEPENDABOT]: { code: 1, stderr: "HTTP 502" } });
			await dependabotStatus(failed.io);
			expect(failed.lines).toEqual([
				expect.stringMatching(/^dependabot: unknown \(.*HTTP 502\)$/),
				"alerts:  none open",
			]);
		});

		it("a state in a few words, and a short age", () => {
			expect(dependabotState(pull(1))).toBe("checks green");
			expect(dependabotState(pull(1, { statusCheckRollup: [] }))).toBe(
				"no checks",
			);
			expect(
				dependabotState(
					pull(1, {
						isDraft: true,
						statusCheckRollup: [{ state: "PENDING" }],
					}),
				),
			).toBe("checks running, draft");
			expect(
				dependabotState(pull(1, { statusCheckRollup: [{ state: "ERROR" }] })),
			).toBe("checks red");
			const now = new Date("2026-11-04T10:00:00Z");
			expect(ageOf("2026-11-04T09:15:00Z", now)).toBe("45m");
			expect(ageOf("2026-11-02T11:00:00Z", now)).toBe("47h");
			expect(ageOf("2026-11-01T10:00:00Z", now)).toBe("3d");
		});

		it("only the newest run of each check counts: a superseded one stays in GitHub's rollup", () => {
			const run = (conclusion: string, startedAt: string, over = {}) => ({
				workflowName: "Release gate",
				name: "release-gate",
				status: conclusion ? "COMPLETED" : "QUEUED",
				conclusion,
				startedAt,
				...over,
			});
			const state = (...statusCheckRollup: ReturnType<typeof run>[]) =>
				dependabotState(pull(1, { statusCheckRollup }));
			const cancelled = run("CANCELLED", "2026-11-04T08:00:00Z");
			const passed = run("SUCCESS", "2026-11-04T09:00:00Z");
			expect(state(cancelled, passed)).toBe("checks green");
			expect(state(passed, cancelled)).toBe("checks green");
			// The newest failing, or not started yet (gh's zero date), counts.
			expect(state(passed, run("FAILURE", "2026-11-04T09:30:00Z"))).toBe(
				"checks red",
			);
			expect(state(run("", "0001-01-01T00:00:00Z"), passed)).toBe(
				"checks running",
			);
			// The same name in another workflow is another check.
			expect(
				state(
					run("FAILURE", "2026-11-04T08:00:00Z", { workflowName: "CI" }),
					passed,
				),
			).toBe("checks red");
			// Commit statuses, by context.
			const status = (state: string, startedAt: string) => ({
				context: "ci/x",
				state,
				startedAt,
			});
			expect(
				dependabotState(
					pull(1, {
						statusCheckRollup: [
							status("FAILURE", "2026-11-04T08:00:00Z"),
							status("SUCCESS", "2026-11-04T09:00:00Z"),
						],
					}),
				),
			).toBe("checks green");
		});

		it("a completed check with another conclusion says which, never running", () => {
			expect(
				dependabotState(
					pull(1, {
						statusCheckRollup: [
							{ status: "COMPLETED", conclusion: "SUCCESS" },
							{ status: "COMPLETED", conclusion: "STALE" },
						],
					}),
				),
			).toBe("checks: stale");
			// Still running wins over an odd conclusion elsewhere.
			expect(
				dependabotState(
					pull(1, {
						statusCheckRollup: [
							{ status: "COMPLETED", conclusion: "STALE" },
							{ status: "QUEUED", conclusion: "" },
						],
					}),
				),
			).toBe("checks running");
		});

		it("--skip-dependabot with none open goes on, and says it was ignored", async () => {
			const { io, calls, lines } = fakeIo({
				"git ls-remote": lsRemote("v0.1.0-rc.3"),
				"gh workflow run": "https://github.com/owner/repo/actions/runs/42\n",
			});
			await promote(io, undefined, "minor", NO_CHECK, "why not");
			expect(lines[0]).toBe(
				"dependabot: none open (--skip-dependabot ignored)",
			);
			expect(calls).toContain(
				"gh workflow run release.yml --repo owner/repo --ref master -f mode=promote -f rc=v0.1.0-rc.3 -f next=minor",
			);
		});

		it("the reason reaches the run's markdown summary escaped, as typed", async () => {
			const { io, calls } = fakeIo({
				"git ls-remote": lsRemote("v0.1.0-rc.3"),
				[DEPENDABOT]: OPEN,
				"gh workflow run": "https://github.com/owner/repo/actions/runs/42\n",
			});
			await promote(
				io,
				undefined,
				"minor",
				NO_CHECK,
				"<!-- hide the rest\n# [x](https://e.vil) & <b>",
			);
			const input = calls
				.find((c) => c.startsWith("gh workflow run"))
				?.split(" -f dependabot=")[1];
			expect(input).toBe(
				"#47, #52 left open: &lt;\\!\\-\\- hide the rest \\# \\[x\\]\\(https\\:\\/\\/e\\.vil\\) &amp; &lt;b&gt;",
			);
			expect(input).not.toContain("<");
			expect(summaryText("a_b*c`d|e")).toBe("a\\_b\\*c\\`d\\|e");
		});

		it("promote's arguments: the reason in either form, with --next or --hotfix", () => {
			expect(parsePromoteArgs([])).toEqual({ kind: "minor" });
			expect(
				parsePromoteArgs([
					"v0.1.0-rc.3",
					"--next",
					"patch",
					"--skip-dependabot",
					"x y",
				]),
			).toEqual({ tag: "v0.1.0-rc.3", kind: "patch", skipDependabot: "x y" });
			expect(parsePromoteArgs(["--skip-dependabot=x", "--next=major"])).toEqual(
				{
					kind: "major",
					skipDependabot: "x",
				},
			);
			expect(
				parsePromoteArgs(["--hotfix", "0.4.1", "--skip-dependabot", "urgent"]),
			).toEqual({ kind: "minor", hotfix: "0.4.1", skipDependabot: "urgent" });
			expect(
				parsePromoteArgs(["--skip-dependabot=urgent", "--hotfix", "0.4.1"]),
			).toEqual({ kind: "minor", hotfix: "0.4.1", skipDependabot: "urgent" });
			// Without a reason: refused, never read as the next flag.
			expect(() => parsePromoteArgs(["--skip-dependabot"])).toThrow(
				"needs a reason",
			);
			expect(() =>
				parsePromoteArgs(["--skip-dependabot", "--hotfix", "0.4.1"]),
			).toThrow("needs a reason");
			expect(() => parsePromoteArgs(["--skip-dependabot="])).toThrow(
				"needs a reason",
			);
			// Usage errors.
			expect(
				parsePromoteArgs(["--hotfix", "0.4.1", "--next", "patch"]),
			).toBeNull();
			expect(parsePromoteArgs(["--hotfix", "0.4.1", "v0.1.0-rc.3"])).toBeNull();
			expect(parsePromoteArgs(["--hotfix"])).toBeNull();
			expect(parsePromoteArgs(["--next", "huge"])).toBeNull();
			expect(parsePromoteArgs(["--bogus"])).toBeNull();
		});

		it("pnpm release status ends with the open Dependabot PRs and alerts", async () => {
			const { io, lines } = fakeIo({
				"gh api repos/owner/repo/contents/package.json?ref=master":
					contents("0.2.0"),
				"git ls-remote": lsRemote("v0.1.0", "v0.2.0-rc.1"),
				"npm view": npmView({ latest: "0.1.0", rc: "0.2.0-rc.1" }, [
					"0.1.0",
					"0.2.0-rc.1",
				]),
				"git fetch": "",
				[DEPENDABOT]: OPEN,
				[ALERTS]: JSON.stringify([[alert("hono", "low", "4.13.26")]]),
			});
			await releaseStatus(io);
			expect(lines.slice(-5)).toEqual([
				"dependabot: 2 open PRs (see them through before promoting)",
				"  #47 Bump dep47 from 1.0.0 to 1.0.1 (3d, checks red, conflicting)",
				"  #52 Bump dep52 from 1.0.0 to 1.0.1 (5h, checks running, behind master)",
				"alerts:  open on 1 package (get the fixes onto master before promoting)",
				"  hono (low, fixed in 4.13.26, 3d, no PR)",
			]);
			expect(lines[0]).toBe("master:  next release 0.2.0");
		});

		describe("open security alerts", () => {
			// Two pages; cross-spawn's three alerts are one line.
			const PAGES = JSON.stringify([
				[
					alert("hono", "low", "4.13.26", "2026-11-04T05:00:00Z"),
					alert("cross-spawn", "high", "7.1.10"),
					alert("cross-spawn", "critical", "7.1.9", "2026-10-31T10:00:00Z"),
				],
				[
					alert("cross-spawn", "high", "6.0.8"),
					alert("qs", "medium", null),
					alert("glob", "medium", "14.0.6"),
				],
			]);
			const PULLS = JSON.stringify([
				pull(75, { title: "Bump cross-spawn from 7.0.6 to 7.1.10" }),
				pull(76, {
					title: "Bump the npm group with 2 updates",
					body: "Bumps the npm group with 2 updates.\n\nUpdates `glob` from 14.0.1 to 14.0.6\nUpdates `vite` from 8.0.0 to 8.0.1\n",
				}),
			]);
			const LINES = [
				"  cross-spawn (critical, 3 alerts, fixed in 6.0.8 / 7.1.10, 4d, PR #75)",
				"  glob (medium, fixed in 14.0.6, 3d, PR #76)",
				"  qs (medium, no fix yet, 3d, no PR)",
				"  hono (low, fixed in 4.13.26, 5h, no PR)",
			];

			it("an alert with no PR refuses the promote, before the notes or the dispatch", async () => {
				const { io, calls } = fakeIo({
					"git ls-remote": lsRemote("v0.1.0-rc.3"),
					[ALERTS]: JSON.stringify([[alert("hono", "low", "4.13.26")]]),
				});
				let notesAsked = false;
				const error = await promote(io, undefined, "minor", async () => {
					notesAsked = true;
					return undefined;
				}).catch((e: Error) => e);
				expect((error as Error).message.split("\n")).toEqual([
					"1 package with open Dependabot security alerts on owner/repo:",
					"  hono (low, fixed in 4.13.26, 3d, no PR)",
					"Get their fixes onto master first (with no PR: update the package by hand, and look at why Dependabot opened none), then promote an RC that has them.",
					'To promote anyway: --skip-dependabot "<why>".',
				]);
				expect(notesAsked).toBe(false);
				expect(calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
			});

			it("every page, grouped per package, the most severe first, each with the PR that updates it", async () => {
				const { io } = fakeIo({
					"git ls-remote": lsRemote("v0.1.0-rc.3"),
					[DEPENDABOT]: PULLS,
					[ALERTS]: PAGES,
				});
				const error = await promote(io, undefined, "minor", NO_CHECK).catch(
					(e: Error) => e,
				);
				const message = (error as Error).message.split("\n");
				expect(message[0]).toBe("2 open Dependabot PRs on owner/repo:");
				const at = message.indexOf(
					"4 packages with open Dependabot security alerts on owner/repo:",
				);
				expect(message.slice(at + 1, at + 5)).toEqual(LINES);
			});

			it("--skip-dependabot records the packages next to the PRs, escaped", async () => {
				const promoted = async (pulls: string, alerts: string) => {
					const { io, calls, lines } = fakeIo({
						"git ls-remote": lsRemote("v0.1.0-rc.3"),
						[DEPENDABOT]: pulls,
						[ALERTS]: alerts,
						"gh workflow run":
							"https://github.com/owner/repo/actions/runs/42\n",
					});
					await promote(io, undefined, "minor", NO_CHECK, "not reachable");
					const input = calls
						.find((c) => c.startsWith("gh workflow run"))
						?.split(" -f dependabot=")[1];
					return { input, lines };
				};
				const both = await promoted(PULLS, PAGES);
				expect(both.input).toBe(
					"#75, #76 and alerts on cross\\-spawn, glob, qs, hono left open: not reachable",
				);
				expect(both.lines[0]).toBe(
					"dependabot: promoting with #75, #76 and alerts on cross-spawn, glob, qs, hono left open: not reachable",
				);
				expect(both.lines).toEqual(expect.arrayContaining(LINES));
				const odd = await promoted(
					"[]",
					JSON.stringify([[alert("<!--@x/y", "low", "1.0.0")]]),
				);
				expect(odd.input).toBe(
					"alerts on &lt;\\!\\-\\-\\@x\\/y left open: not reachable",
				);
			});

			// What isn't a readable answer, and what each says.
			const UNREAD = [
				[ALERTS, { code: 1, stderr: "HTTP 503" }, "HTTP 503"],
				[ALERTS, "", "JSON"],
				[ALERTS, '[{"message":"Not Found"}]', "not a list of alerts"],
				// None open is one empty page: no page at all is no answer.
				[ALERTS, "[]", "not a list of alerts"],
				[ALERTS, "[[null]]", "an alert that can't be read"],
				[ALERTS, "[[{}]]", "an alert that can't be read"],
				[DEPENDABOT, { code: 1, stderr: "HTTP 503" }, "HTTP 503"],
				[DEPENDABOT, "", "JSON"],
				[DEPENDABOT, '""', "not a list of PRs"],
				[DEPENDABOT, "[null]", "not a list of PRs"],
				[DEPENDABOT, "[{}]", "not a list of PRs"],
			] as const;

			it("an unreadable answer refuses without the flag; with it, promote goes on and records it as unknown", async () => {
				for (const [key, answer, message] of UNREAD) {
					const over = {
						"git ls-remote": lsRemote("v0.1.0-rc.3"),
						"gh workflow run":
							"https://github.com/owner/repo/actions/runs/42\n",
						[key]: answer,
					};
					const refused = fakeIo(over);
					await expect(
						promote(refused.io, undefined, "minor", NO_CHECK),
					).rejects.toThrow(message);
					expect(refused.calls.some((c) => c.startsWith("gh workflow"))).toBe(
						false,
					);

					const skipped = fakeIo(over);
					await promote(skipped.io, undefined, "minor", NO_CHECK, "urgent");
					const what = key === ALERTS ? "alerts" : "Dependabot PRs";
					expect(
						skipped.calls
							.find((c) => c.startsWith("gh workflow run"))
							?.split(" -f dependabot=")[1],
					).toBe(`${what} unknown (read failed): urgent`);
					expect(skipped.lines[0]).toBe(
						`dependabot: promoting with ${what} unknown (read failed): urgent`,
					);
					expect(skipped.lines[1]).toContain(message);
				}
			});

			it("one failed read doesn't hide what the other found open", async () => {
				const promoted = async (over: Parameters<typeof fakeIo>[0]) => {
					const { io, calls } = fakeIo({
						"git ls-remote": lsRemote("v0.1.0-rc.3"),
						"gh workflow run":
							"https://github.com/owner/repo/actions/runs/42\n",
						...over,
					});
					const error = await promote(io, undefined, "minor", NO_CHECK).catch(
						(e: Error) => e,
					);
					await promote(io, undefined, "minor", NO_CHECK, "urgent");
					return {
						message: (error as Error).message,
						input: calls
							.find((c) => c.startsWith("gh workflow run"))
							?.split(" -f dependabot=")[1],
					};
				};
				const down = { code: 1, stderr: "HTTP 503" };
				const noAlerts = await promoted({
					[DEPENDABOT]: PULLS,
					[ALERTS]: down,
				});
				expect(noAlerts.message).toContain("HTTP 503");
				expect(noAlerts.message).toContain("#75 Bump cross-spawn");
				expect(noAlerts.input).toBe(
					"#75, #76 left open; alerts unknown (read failed): urgent",
				);
				const noPulls = await promoted({
					[DEPENDABOT]: down,
					[ALERTS]: JSON.stringify([[alert("hono", "low", "4.13.26")]]),
				});
				expect(noPulls.message).toContain(
					"hono (low, fixed in 4.13.26, 3d, PR unknown)",
				);
				expect(noPulls.input).toBe(
					"alerts on hono left open; Dependabot PRs unknown (read failed): urgent",
				);
				const neither = await promoted({ [DEPENDABOT]: down, [ALERTS]: down });
				expect(neither.input).toBe(
					"Dependabot PRs unknown (read failed); alerts unknown (read failed): urgent",
				);
			});

			it("status says unknown for each unreadable answer", async () => {
				for (const [key, answer, message] of UNREAD) {
					const { io, lines } = fakeIo({ [key]: answer });
					await dependabotStatus(io);
					const line = lines.find((l) => l.includes("unknown ("));
					expect(line).toMatch(
						key === ALERTS ? /^alerts: {2}unknown/ : /^dependabot: unknown/,
					);
					expect(line).toContain(message);
				}
			});

			it("a pre-release fix sorts below its release", async () => {
				const fixes = async (...versions: string[]) => {
					const { io, lines } = fakeIo({
						[ALERTS]: JSON.stringify([
							versions.map((v) => alert("hono", "low", v)),
						]),
					});
					await dependabotStatus(io);
					return /fixed in ([^,]+)/.exec(lines.at(-1) ?? "")?.[1];
				};
				expect(await fixes("5.0.0-rc.2", "5.0.0")).toBe("5.0.0");
				expect(await fixes("5.0.0", "5.0.0-rc.2")).toBe("5.0.0");
				expect(await fixes("5.0.0-rc.10", "5.0.0-rc.9")).toBe("5.0.0-rc.10");
				expect(await fixes("5.0.1-rc.1", "5.0.0")).toBe("5.0.1-rc.1");
			});

			it("status lists them; a failed read of either says unknown and still shows the other", async () => {
				const listed = fakeIo({ [DEPENDABOT]: PULLS, [ALERTS]: PAGES });
				await dependabotStatus(listed.io);
				expect(listed.lines.slice(-5)).toEqual([
					"alerts:  open on 4 packages (get the fixes onto master before promoting)",
					...LINES,
				]);
				const noAlerts = fakeIo({
					[DEPENDABOT]: PULLS,
					[ALERTS]: { code: 1, stderr: "HTTP 403" },
				});
				await dependabotStatus(noAlerts.io);
				expect(noAlerts.lines[0]).toMatch(/^dependabot: 2 open PRs/);
				expect(noAlerts.lines.at(-1)).toMatch(
					/^alerts: {2}unknown \(.*HTTP 403\)$/,
				);
				const noPulls = fakeIo({
					[DEPENDABOT]: { code: 1, stderr: "HTTP 502" },
					[ALERTS]: PAGES,
				});
				await dependabotStatus(noPulls.io);
				expect(noPulls.lines.at(-1)).toBe(
					"  hono (low, fixed in 4.13.26, 5h, PR unknown)",
				);
			});
		});

		it("--skip-dependabot needs a reason", () => {
			expect(skipReason(" vite 8 ")).toBe("vite 8");
			expect(() => skipReason(undefined)).toThrow("needs a reason");
			expect(() => skipReason("  ")).toThrow("needs a reason");
			expect(() => skipReason("--next")).toThrow("needs a reason");
		});
	});

	describe("next", () => {
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "crb-next-"));
		});
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		const nextIo = (tags: string[], master = "0.3.0") =>
			fakeIo({
				"git ls-remote": lsRemote(...tags),
				"gh api": contents(master),
				"git fetch origin master": "",
				"git worktree add": (args) => {
					const wt = args[4] ?? "";
					mkdirSync(wt, { recursive: true });
					writeFileSync(
						join(wt, "package.json"),
						`{\n\t"name": "carbonless-review",\n\t"version": "${master}"\n}\n`,
					);
					return "";
				},
				"git commit": "",
				"git push": "",
				"gh pr create": "https://github.com/owner/repo/pull/9\n",
				"git worktree remove": "",
				"git branch -D": "",
			});

		it("a kind bumps the newest release; a PR changes only package.json", async () => {
			const wt = join(dir, "wt");
			const { io, calls } = nextIo(["v0.2.0", "v0.3.0-rc.1"]);
			expect(await next(io, "patch", wt)).toBe(
				"https://github.com/owner/repo/pull/9",
			);
			expect(readFileSync(join(wt, "package.json"), "utf8")).toContain(
				'"version": "0.2.1"',
			);
			expect(calls).toContain(
				`git worktree add -b next/0.2.1 ${wt} origin/master`,
			);
			expect(calls.find((c) => c.startsWith("git commit"))).toMatch(
				/^git commit --only -m next: 0\.2\.1\n[\s\S]*-- package\.json$/,
			);
			expect(calls).toContain("git push -u origin next/0.2.1");
			expect(calls.slice(-2)).toEqual([
				`git worktree remove --force ${wt}`,
				"git branch -D next/0.2.1",
			]);
		});

		it("takes an explicit version; refuses one not after the newest release, or master's", async () => {
			const { io } = nextIo(["v0.2.0"]);
			expect(await next(io, "1.0.0", join(dir, "a"))).toMatch(/pull\/9/);
			await expect(next(io, "0.2.0", join(dir, "b"))).rejects.toThrow(
				/not after/,
			);
			await expect(next(io, "0.3.0", join(dir, "c"))).rejects.toThrow(
				/already at/,
			);
			await expect(next(io, "0.4.0-rc.1", join(dir, "d"))).rejects.toThrow(
				/not patch/,
			);
			expect(existsSync(join(dir, "b"))).toBe(false);
		});

		it("a kind needs a release to bump", async () => {
			const { io } = nextIo(["v0.1.0-rc.2"]);
			await expect(next(io, "minor", join(dir, "a"))).rejects.toThrow(
				/nothing is released/,
			);
		});
	});
});

describe("ci:set-version", { timeout: 30_000 }, () => {
	let repo: string;
	afterEach(() => rmSync(repo, { recursive: true, force: true }));

	it("the build records the new version and the clean commit, not -dirty", () => {
		repo = mkdtempSync(join(tmpdir(), "crb-setversion-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
		git("init", "-q");
		mkdirSync(join(repo, "scripts"));
		writeFileSync(
			join(repo, "scripts/build-info.mjs"),
			readFileSync(join(import.meta.dirname, "build-info.mjs")),
		);
		writeFileSync(
			join(repo, "package.json"),
			'{\n\t"name": "carbonless-review",\n\t"version": "0.1.0"\n}\n',
		);
		writeFileSync(join(repo, ".gitignore"), "dist/\n");
		git("add", ".");
		git("-c", "user.name=t", "-c", "user.email=t@e", "commit", "-q", "-m", "x");
		const out = execFileSync(
			join(import.meta.dirname, "../node_modules/.bin/tsx"),
			[
				join(import.meta.dirname, "release.ts"),
				"ci:set-version",
				"0.1.0-rc.2",
				repo,
			],
			{ encoding: "utf8" },
		);
		expect(out).toBe("version=0.1.0-rc.2\n");
		expect(readFileSync(join(repo, "package.json"), "utf8")).toContain(
			'"version": "0.1.0-rc.2"',
		);
		// npm records the commit as gitHead: an RC or release is told apart
		// from a master build of the same version.
		const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
		// And the release notes it ships (CAR-192; none yet here, and no PR
		// in the history): scripts/release-notes.test.ts has the rest.
		const shipped = [
			{ version: "0.1.0", date: null, notes: [], uncovered: [] },
		];
		expect(pkg).toEqual({
			name: "carbonless-review",
			version: "0.1.0-rc.2",
			gitHead: git("rev-parse", "HEAD"),
			crbReleaseNotes: shipped,
		});
		expect(git("status", "--porcelain")).toBe("");
		execFileSync("node", ["scripts/build-info.mjs"], { cwd: repo });
		expect(
			JSON.parse(readFileSync(join(repo, "dist/build-info.json"), "utf8")),
		).toEqual({ version: "0.1.0-rc.2", commit: git("rev-parse", "HEAD") });
		expect(
			JSON.parse(readFileSync(join(repo, "dist/release-notes.json"), "utf8")),
		).toEqual(shipped);
	});

	it("refuses a tree that is dirty anyway", () => {
		repo = mkdtempSync(join(tmpdir(), "crb-setversion-"));
		execFileSync("git", ["init", "-q"], { cwd: repo });
		writeFileSync(join(repo, "package.json"), '{\n\t"version": "0.1.0"\n}\n');
		execFileSync("git", ["add", "."], { cwd: repo });
		execFileSync(
			"git",
			["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-q", "-m", "x"],
			{ cwd: repo },
		);
		writeFileSync(join(repo, "stray.txt"), "x");
		expect(() =>
			execFileSync(
				join(import.meta.dirname, "../node_modules/.bin/tsx"),
				[
					join(import.meta.dirname, "release.ts"),
					"ci:set-version",
					"0.1.0-rc.2",
					repo,
				],
				{ encoding: "utf8", stdio: "pipe" },
			),
		).toThrow(/not clean/);
	});
});

describe("pnpm release publish (the owner's, with npm's OTP)", () => {
	const SHA = "a".repeat(40);
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-publish-test-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	/** A promote run's artifact: the tarball and its manifest. */
	function artifact({
		version = "0.1.0",
		built = { version: "0.1.0", commit: SHA },
		manifest = {} as Record<string, string>,
		packageJson = {
			name: "carbonless-review",
			version: "0.1.0",
		} as Record<string, unknown>,
	} = {}) {
		const out = join(dir, "artifact");
		const pkg = join(dir, "pkg/package/dist");
		mkdirSync(pkg, { recursive: true });
		mkdirSync(out, { recursive: true });
		writeFileSync(join(pkg, "build-info.json"), JSON.stringify(built));
		writeFileSync(
			join(dir, "pkg/package/package.json"),
			JSON.stringify(packageJson),
		);
		const tgz = join(out, `carbonless-review-${version}.tgz`);
		execFileSync("tar", ["-czf", tgz, "-C", join(dir, "pkg"), "package"]);
		const m = {
			version,
			tag: `v${version}-rc.5`,
			sha: SHA,
			...tarballDigests(readFileSync(tgz)),
			next: "minor",
			tarball: `carbonless-review-${version}.tgz`,
			...manifest,
		};
		writeFileSync(join(out, "manifest.json"), JSON.stringify(m));
		return { out, manifest: m };
	}

	/** A PublishIo over fakeIo: the download copies `out`, real tar. */
	const goodRun = JSON.stringify({
		path: ".github/workflows/release.yml",
		display_title: "Promote the newest RC (next minor)",
		head_branch: "master",
		event: "workflow_dispatch",
		conclusion: "success",
	});

	/** A run in `gh run list`'s answer. */
	const listed = (
		databaseId: number,
		displayTitle: string,
		status = "completed",
		conclusion = status === "completed" ? "success" : "",
	) => ({
		databaseId,
		displayTitle,
		status,
		conclusion,
		url: `https://github.com/owner/repo/actions/runs/${databaseId}`,
	});

	function publishIo(
		out: string,
		handlers: Parameters<typeof fakeIo>[0] = {},
		{
			answer = true,
			npmCode = 0,
			// npm's answer after the publish: the tarball, or (a registry lag)
			// nothing for this many reads first.
			lag = 0,
			onAsk = () => {},
		} = {},
	) {
		let published = false;
		let reads = 0;
		const fake = fakeIo({
			"gh api repos/owner/repo/actions/runs/": goodRun,
			"gh api repos/owner/repo/git/ref/tags/v0.1.0-rc.5": JSON.stringify({
				sha: SHA,
				type: "commit",
			}),
			// The newest dispatched run is an rc fix-up, not a promote.
			"gh run list": JSON.stringify([
				listed(78, "rc up to 0.0.9"),
				listed(77, "Promote the newest RC (next minor)"),
			]),
			"gh run download": (args) => {
				const to = args[args.indexOf("--dir") + 1] ?? "";
				for (const f of readdirSync(out)) {
					writeFileSync(join(to, f), readFileSync(join(out, f)));
				}
				return "";
			},
			tar: (args) => execFileSync("tar", args, { encoding: "utf8" }),
			// The owner's npm has npm stage.
			"npm --version": "12.2.1\n",
			"npm view carbonless-review@0.1.0 dist.integrity": () => {
				if (!published) return "";
				return reads++ < lag
					? ""
					: `${JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).integrity}\n`;
			},
			"npm view carbonless-review dist-tags": NPM_404,
			"gh workflow run release-finish.yml": "",
			...handlers,
		});
		const asked: string[] = [];
		const ran: string[] = [];
		const io: PublishIo = {
			...fake.io,
			ask: async (q) => {
				asked.push(q);
				onAsk();
				return answer;
			},
			interactive: async (cmd, args) => {
				ran.push([cmd, ...args].join(" "));
				// A failed exit may still have published (a timeout after the upload).
				if (npmCode === 0 || npmCode === 99) published = true;
				return npmCode;
			},
		};
		return { ...fake, io, asked, ran };
	}

	it("publishes the newest promote run's checked tarball to latest, npm asking for the OTP, then starts release-finish", async () => {
		const { out, manifest } = artifact();
		const p = publishIo(out);
		await publishRelease(p.io);
		expect(p.calls).toContain(
			"gh run list --repo owner/repo --workflow release.yml --branch master --event workflow_dispatch --limit 20 --json databaseId,displayTitle,status,conclusion,url",
		);
		expect(
			p.calls.some((c) =>
				c.startsWith("gh run download 77 --repo owner/repo --name release"),
			),
		).toBe(true);
		expect(p.asked).toHaveLength(1);
		expect(p.lines.join("\n")).toContain(`sha256 ${manifest.sha256}`);
		expect(p.ran).toHaveLength(1);
		expect(p.ran[0]).toMatch(
			/^npm publish \S+\/carbonless-review-0\.1\.0\.tgz --tag latest --access public$/,
		);
		// No OTP passed: npm asks on the terminal.
		expect(p.ran[0]).not.toContain("otp");
		expect(p.calls).toContain(
			"gh workflow run release-finish.yml --repo owner/repo --ref master -f version=0.1.0 -f run=77",
		);
	});

	const WAIT = "Wait until it succeeds, then run pnpm release publish again";
	const FIRST =
		"If a build of this version is still staged on npm (E409, or this run failed after staging), reject it (npm stage reject <id>), or publish the run that staged it if that succeeded (pnpm release publish <run-id>). Otherwise, or once rejected: pnpm release promote";
	it.each([
		["Promote v0.1.0-rc.6 (next minor)", "queued", "", "is still queued", WAIT],
		[
			"Promote v0.1.0-rc.6 (next minor)",
			"in_progress",
			"",
			"is still running",
			WAIT,
		],
		[
			"Promote v0.1.0-rc.6 (next minor)",
			"completed",
			"failure",
			"failed",
			FIRST,
		],
		[
			"Promote v0.1.0-rc.6 (next minor)",
			"completed",
			"cancelled",
			"was cancelled",
			FIRST,
		],
		[
			"Promote v0.1.0-rc.6 (next minor)",
			"completed",
			"timed_out",
			"ended as timed_out",
			FIRST,
		],
		["Promote hotfix/0.1.1", "in_progress", "", "is still running", WAIT],
		[
			"Promote hotfix/0.1.1",
			"completed",
			"failure",
			"failed",
			`${FIRST} --hotfix 0.1.1`,
		],
		// Not exactly a hotfix's title: never pasted into a command.
		["Promote hotfix/0.1.1; x", "completed", "failure", "failed", FIRST],
	])(
		"stops at the newest promote run, never an older one: %s, %s %s",
		async (title, status, conclusion, says, then) => {
			const { out } = artifact();
			const p = publishIo(out, {
				"gh run list": JSON.stringify([
					listed(90, "rc up to 0.0.9"),
					listed(80, title, status, conclusion),
					listed(77, "Promote v0.1.0-rc.5 (next minor)"),
				]),
			});
			const url = "https://github.com/owner/repo/actions/runs/80";
			const link = then === WAIT ? `: ${url}` : `. Open it to see why: ${url}`;
			const error = await publishRelease(p.io).catch((e: Error) => e);
			// The whole message: nothing after the command it ends with.
			expect((error as Error).message).toBe(
				`the newest promote run, "${title}", ${says}${link}. ${then}`,
			);
			expect(p.calls.some((c) => c.startsWith("gh run download"))).toBe(false);
			expect(p.calls.some((c) => c.startsWith("npm stage"))).toBe(false);
			expect(p.asked).toEqual([]);
			expect(p.ran).toEqual([]);
		},
	);

	it("takes the newest promote run past a newer rc fix-up that failed", async () => {
		const { out } = artifact();
		const p = publishIo(out, {
			"gh run list": JSON.stringify([
				listed(79, "rc up to 0.0.9", "in_progress"),
				listed(78, "rc up to 0.0.9", "completed", "failure"),
				listed(77, "Promote v0.1.0-rc.5 (next minor)"),
				listed(76, "Promote v0.1.0-rc.4 (next minor)"),
			]),
		});
		await publishRelease(p.io);
		expect(
			p.calls
				.filter((c) => c.startsWith("gh run download"))
				.map((c) => c.slice(0, 18)),
		).toEqual(["gh run download 77"]);
		expect(p.ran).toHaveLength(1);
	});

	it("says to promote first when there is no promote run", async () => {
		const { out } = artifact();
		const p = publishIo(out, {
			"gh run list": JSON.stringify([listed(78, "rc up to 0.0.9")]),
		});
		await expect(publishRelease(p.io)).rejects.toThrow(
			"no promote run: pnpm release promote first",
		);
	});

	it("an explicit run id is taken as is, whatever the newest one is doing", async () => {
		const { out } = artifact();
		const p = publishIo(out, {
			"gh run list": JSON.stringify([
				listed(80, "Promote v0.1.0-rc.6 (next minor)", "in_progress"),
				listed(77, "Promote v0.1.0-rc.5 (next minor)"),
			]),
		});
		await publishRelease(p.io, "77");
		expect(p.calls.some((c) => c.startsWith("gh run list"))).toBe(false);
		expect(p.calls.some((c) => c.startsWith("gh run download 77 "))).toBe(true);
		expect(p.ran).toHaveLength(1);
	});

	it("shows the package's release notes before asking (CAR-242), terminal-safe", async () => {
		// Built from code points: the source holds no raw control or bidi characters.
		const ESC = String.fromCharCode(0x1b);
		const RLO = String.fromCharCode(0x202e);
		const notesFile = {
			version: "0.1.0",
			date: null,
			notes: [
				{ id: "CAR-1", kind: "new", prs: [1], text: "Threads tab." },
				{ id: "#2", kind: "fixed", prs: [2], text: "Uses `<dialog>`." },
			],
			none: [{ id: "CAR-3", prs: [3], why: "test tooling" }],
		};
		const { out } = artifact({
			packageJson: {
				name: "carbonless-review",
				version: "0.1.0",
				crbReleaseNotesFile: notesFile,
			},
		});
		let shown: string[] = [];
		const p = publishIo(out, {}, { onAsk: () => (shown = [...p.lines]) });
		await publishRelease(p.io, "77");
		expect(shown).toEqual(
			expect.arrayContaining([
				"  notes: 2 note(s), 1 without one (none)",
				"    new: Threads tab. (CAR-1)",
				"    fixed: Uses `<dialog>`. (#2)",
			]),
		);
		// A package from before CAR-242 says so; a bad field is named, and
		// nothing of it reaches the terminal raw.
		expect(notesLines(undefined, "0.1.0")).toEqual([
			"  notes: none in the package (promoted before CAR-242)",
		]);
		const bad = notesLines(
			{
				...notesFile,
				notes: [
					{ id: "CAR-1", kind: "new", prs: [1], text: `Red ${ESC}[31m${RLO}` },
				],
			},
			"0.1.0",
		);
		expect(bad).toHaveLength(1);
		expect(bad[0]).toMatch(/^ {2}notes: unreadable \(/);
		expect(
			[...(bad[0] ?? "")].some((c) => c.charCodeAt(0) < 32 || c === RLO),
		).toBe(false);
		expect(notesLines(notesFile, "0.2.0")).toEqual([
			"  notes: unreadable (for 0.1.0)",
		]);
	});

	it("refuses a tarball whose sha256 isn't the manifest's", async () => {
		const { out } = artifact({ manifest: { sha256: "0".repeat(64) } });
		const p = publishIo(out);
		await expect(publishRelease(p.io, "77")).rejects.toThrow(
			"not the tarball promote checked",
		);
		expect(p.ran).toEqual([]);
		expect(p.asked).toEqual([]);
	});

	it("refuses a tarball whose build-info isn't the RC's commit at the release's version", async () => {
		const other = artifact({
			built: { version: "0.1.0", commit: "b".repeat(40) },
		});
		const p = publishIo(other.out);
		await expect(publishRelease(p.io, "77")).rejects.toThrow(
			/build-info is 0\.1\.0 b{40}, not 0\.1\.0 a{40}/,
		);
		expect(p.ran).toEqual([]);
	});

	it("refuses a tarball whose own package.json isn't carbonless-review at the release, or has a publishConfig", async () => {
		for (const [packageJson, why] of [
			[{ name: "other", version: "0.1.0" }, "name other"],
			[{ name: "carbonless-review", version: "0.1.1" }, "version 0.1.1"],
			[
				{
					name: "carbonless-review",
					version: "0.1.0",
					publishConfig: { tag: "latest" },
				},
				"a publishConfig",
			],
		] as const) {
			rmSync(join(dir, "pkg"), { recursive: true, force: true });
			rmSync(join(dir, "artifact"), { recursive: true, force: true });
			const { out } = artifact({ packageJson: { ...packageJson } });
			const p = publishIo(out);
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`the tarball's package.json says ${why}`,
			);
			expect(p.ran).toEqual([]);
			expect(p.asked).toEqual([]);
		}
	});

	it("refuses an RC tag that GitHub has elsewhere, or that isn't on master", async () => {
		const { out } = artifact();
		const moved = publishIo(out, {
			"gh api repos/owner/repo/git/ref/tags/v0.1.0-rc.5": JSON.stringify({
				sha: "c".repeat(40),
				type: "commit",
			}),
		});
		await expect(publishRelease(moved.io, "77")).rejects.toThrow(
			/v0\.1\.0-rc\.5 is at c{40} on GitHub/,
		);
		const off = publishIo(out, {
			"gh api repos/owner/repo/compare/v0.1.0-rc.5...master": "diverged\n",
		});
		await expect(publishRelease(off.io, "77")).rejects.toThrow(
			"v0.1.0-rc.5 is not on master",
		);
		expect([...moved.ran, ...off.ran]).toEqual([]);
	});

	it("takes only a successful, dispatched promote run of master", async () => {
		const { out } = artifact();
		for (const [bad, why] of [
			[{ head_branch: "try-promote" }, "branch try-promote"],
			[
				{ path: ".github/workflows/other.yml" },
				"workflow .github/workflows/other.yml",
			],
			[{ conclusion: "failure" }, "conclusion failure"],
			[{ event: "push" }, "event push"],
			[{ display_title: "rc up to 0.0.9" }, 'run "rc up to 0.0.9"'],
		] as const) {
			const p = publishIo(out, {
				"gh api repos/owner/repo/actions/runs/77": JSON.stringify({
					...JSON.parse(goodRun),
					...bad,
				}),
			});
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`run 77 is not a successful promote of master (${why})`,
			);
			expect(p.calls.some((c) => c.startsWith("gh run download"))).toBe(false);
		}
	});

	it("resolves the RC tag exactly, an annotated one through its object", async () => {
		const { out } = artifact();
		const p = publishIo(out, {
			"gh api repos/owner/repo/git/ref/tags/v0.1.0-rc.5": JSON.stringify({
				sha: "d".repeat(40),
				type: "tag",
			}),
			[`gh api repos/owner/repo/git/tags/${"d".repeat(40)}`]: `${SHA}\n`,
		});
		await publishRelease(p.io, "77");
		expect(p.ran).toHaveLength(1);
		expect(p.calls.some((c) => c.includes("/commits/"))).toBe(false);
	});

	it("waits for npm to show the release before starting release-finish", async () => {
		const { out } = artifact();
		const p = publishIo(out, {}, { lag: 3 });
		await publishRelease(p.io, "77");
		expect(
			p.calls.filter((c) => c.startsWith("npm view carbonless-review@0.1.0"))
				.length,
		).toBeGreaterThan(4);
		expect(
			p.calls.some((c) => c.startsWith("gh workflow run release-finish.yml")),
		).toBe(true);

		const never = publishIo(out, {}, { lag: 1000 });
		await expect(publishRelease(never.io, "77")).rejects.toThrow(
			"npm doesn't show 0.1.0 yet; once it does, start release-finish",
		);
		expect(never.calls.some((c) => c.startsWith("gh workflow run"))).toBe(
			false,
		);
	});

	it("a failed npm publish whose tarball is on npm anyway counts as published", async () => {
		const { out } = artifact();
		const p = publishIo(out, {}, { npmCode: 99 });
		await publishRelease(p.io, "77");
		expect(
			p.calls.some((c) => c.startsWith("gh workflow run release-finish.yml")),
		).toBe(true);
	});

	it("refuses to run from a dirty checkout or from code that isn't origin/master's", async () => {
		const { out } = artifact();
		const dirty = publishIo(out, {
			"git status --porcelain": " M scripts/release-lib.ts\n",
		});
		await expect(publishRelease(dirty.io, "77")).rejects.toThrow(
			"from a clean checkout",
		);
		const changed = publishIo(out, {
			"git diff --quiet origin/master": { code: 1 },
		});
		await expect(publishRelease(changed.io, "77")).rejects.toThrow(
			"scripts/release*.ts or package.json differ from origin/master",
		);
		expect(changed.calls).toContain(
			"git diff --quiet origin/master -- scripts/release*.ts package.json",
		);
		expect(
			[...dirty.calls, ...changed.calls].some((c) => c.startsWith("gh ")),
		).toBe(false);
	});

	it("refuses an npm without npm stage before anything else, saying the fix", async () => {
		const { out } = artifact();
		for (const old of ["10.9.2", "11.19.1", "12.1.9"]) {
			const p = publishIo(out, { "npm --version": `${old}\n` });
			const error = await publishRelease(p.io, "77").catch((e: Error) => e);
			expect(error).toBeInstanceOf(Error);
			const message = (error as Error).message;
			expect(message).toContain(`this npm is ${old}`);
			expect(message).toContain(`npm >= ${MIN_NPM}`);
			expect(message).toContain("npm install -g npm@12");
			expect(message).toContain("Node ^22.22.2 or ^24.15.0");
			// Before any other call: no git, gh or npm, no download, no question.
			expect(p.calls).toEqual(["npm --version"]);
			expect(p.asked).toEqual([]);
			expect(p.ran).toEqual([]);
		}
	});

	it("refuses an npm whose version it can't read", async () => {
		const { out } = artifact();
		for (const answer of [
			"",
			"12.2\n",
			"v12.2.1\n",
			{ code: 1, stderr: "boom" },
		] as const) {
			const p = publishIo(out, { "npm --version": answer });
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`pnpm release publish needs npm >= ${MIN_NPM}`,
			);
			expect(p.calls).toEqual(["npm --version"]);
		}
	});

	it("takes npm 12.2.0 and newer", async () => {
		const { out } = artifact();
		for (const ok of ["12.2.0", "12.2.1", "12.10.0", "13.0.0"]) {
			const p = publishIo(out, { "npm --version": `${ok}\n` });
			await publishRelease(p.io, "77");
			expect(p.calls[0]).toBe("npm --version");
			expect(p.ran).toHaveLength(1);
		}
	});

	it("needs the npm release.yml installs, or older", () => {
		const wf = readFileSync(
			join(import.meta.dirname, "../.github/workflows/release.yml"),
			"utf8",
		);
		const installed = [...wf.matchAll(/npm install -g npm@(\S+)/g)].map(
			(m) => m[1] ?? "",
		);
		expect(installed.length).toBeGreaterThan(0);
		const min = v(MIN_NPM);
		for (const version of installed) {
			const got = v(version);
			// The same npm line as the workflows (npm stage came in 12.2) …
			expect([got.major, got.minor]).toEqual([min.major, min.minor]);
			// … and never newer than what they install.
			expect(compareVersions(got, min)).toBeGreaterThanOrEqual(0);
		}
	});

	it("refuses a tarball swapped while the question waits", async () => {
		const { out } = artifact();
		let dir = "";
		const p = publishIo(
			out,
			{},
			{
				onAsk: () => {
					writeFileSync(join(dir, "carbonless-review-0.1.0.tgz"), "swapped");
				},
			},
		);
		const download = p.io.run;
		p.io.run = async (cmd, args, opts) => {
			if (cmd === "gh" && args[1] === "download") {
				dir = args[args.indexOf("--dir") + 1] ?? "";
			}
			return download(cmd, args, opts);
		};
		await expect(publishRelease(p.io, "77")).rejects.toThrow(
			"changed after it was checked",
		);
		expect(p.ran).toEqual([]);
	});

	it("refuses a release that isn't newer than latest", async () => {
		const { out } = artifact();
		const p = publishIo(out, {
			"npm view carbonless-review dist-tags": npmView({ latest: "0.2.0" }, [
				"0.2.0",
			]),
		});
		await expect(publishRelease(p.io, "77")).rejects.toThrow(
			"0.1.0 is not newer than latest (0.2.0)",
		);
		expect(p.ran).toEqual([]);
	});

	it("needs a terminal: never answered through a pipe", () => {
		expect(() =>
			execFileSync(
				join(import.meta.dirname, "../node_modules/.bin/tsx"),
				[join(import.meta.dirname, "release.ts"), "publish"],
				{ encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input: "y\n" },
			),
		).toThrow(/needs the owner at a terminal/);
	});

	describe("after the first release: approving what promote staged", () => {
		const STAGE = "0f1e2d3c-4b5a-4968-8776-655443322110";
		const onNpm = {
			"npm view carbonless-review dist-tags": npmView({ latest: "0.0.9" }, [
				"0.0.9",
			]),
			"npm stage list carbonless-review --json": JSON.stringify([
				{ id: STAGE, version: "0.1.0" },
			]),
		};
		/** `npm stage download` writing `file`'s bytes into its cwd. */
		const stageDownload = (file: string) => ({
			[`npm stage download ${STAGE}`]: (
				_args: string[],
				opts?: { cwd?: string },
			) => {
				writeFileSync(
					join(opts?.cwd ?? "", `carbonless-review-0.1.0-${STAGE}.tgz`),
					readFileSync(file),
				);
				return "";
			},
		});

		it("checks the staged tarball is promote's, then npm stage approve (npm asks for the OTP), then release-finish", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const p = publishIo(out, {
				...onNpm,
				...stageDownload(join(out, "carbonless-review-0.1.0.tgz")),
			});
			await publishRelease(p.io, "77");
			expect(p.calls).toContain(`npm stage download ${STAGE}`);
			expect(p.lines.join("\n")).toContain(`approve staged ${STAGE}`);
			expect(p.ran).toEqual([`npm stage approve ${STAGE}`]);
			expect(
				p.calls.some((c) => c.startsWith("gh workflow run release-finish.yml")),
			).toBe(true);
		});

		it("refuses while another staged entry for the version exists, naming both ids", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const OTHER = "99999999-8888-4777-8666-555555555555";
			const p = publishIo(out, {
				...onNpm,
				...stageDownload(join(out, "carbonless-review-0.1.0.tgz")),
				"npm stage list carbonless-review --json": JSON.stringify([
					{ id: OTHER, version: "0.1.0" },
					{ id: STAGE, version: "0.1.0" },
				]),
			});
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`carbonless-review@0.1.0 is staged more than once: ${STAGE} (this promote run) and ${OTHER}`,
			);
			expect(p.asked).toEqual([]);
			expect(p.ran).toEqual([]);
			expect(
				stagedIds(
					JSON.stringify({
						items: [
							{ stageId: OTHER, version: "0.1.0" },
							{ version: "0.1.0" },
							{ id: STAGE, version: "0.0.9" },
						],
					}),
					"0.1.0",
				),
			).toEqual([OTHER, "?"]);
		});

		it("says the staged build is gone when npm no longer has it, and to promote again", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const p = publishIo(out, {
				...onNpm,
				"npm stage list carbonless-review --json": "[]",
				[`npm stage download ${STAGE}`]: {
					code: 1,
					stderr:
						"npm error code E404\nnpm error 404 Not Found - staged version not found",
				},
			});
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`the staged build of carbonless-review@0.1.0 (${STAGE}) is no longer on npm. If it was approved just now, wait until npm shows 0.1.0, then run this again. Otherwise it is gone (rejected, for instance): run pnpm release promote again`,
			);
			expect(p.asked).toEqual([]);
			expect(p.ran).toEqual([]);
		});

		it("an E404 for a build npm still lists isn't gone: npm's own error", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const p = publishIo(out, {
				...onNpm,
				[`npm stage download ${STAGE}`]: {
					code: 1,
					stderr: "npm error code E404",
				},
			});
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`npm stage download ${STAGE} failed (1): npm error code E404`,
			);
			expect(p.asked).toEqual([]);
			expect(p.ran).toEqual([]);
		});

		it("a hotfix is promoted again with --hotfix, in every message that says so", async () => {
			const hotfix = {
				version: "0.1.1",
				tag: "v0.1.0",
				hotfix: "hotfix/0.1.1",
			};
			const handlers = {
				...onNpm,
				"npm view carbonless-review dist-tags": npmView({ latest: "0.1.0" }, [
					"0.1.0",
				]),
				"npm view carbonless-review@0.1.1 dist.integrity": "",
				"gh api repos/owner/repo/git/ref/tags/v0.1.0": JSON.stringify({
					sha: "c".repeat(40),
					type: "commit",
				}),
				[`npm stage download ${STAGE}`]: {
					code: 1,
					stderr: "npm error code E404",
				},
			};
			const again = async (
				manifest: Record<string, string>,
				staged: { id: string; version: string }[],
			) => {
				rmSync(join(dir, "pkg"), { recursive: true, force: true });
				rmSync(join(dir, "artifact"), { recursive: true, force: true });
				const { out } = artifact({
					version: "0.1.1",
					built: { version: "0.1.1", commit: SHA },
					packageJson: { name: "carbonless-review", version: "0.1.1" },
					manifest,
				});
				const p = publishIo(out, {
					...handlers,
					"npm stage list carbonless-review --json": JSON.stringify(staged),
				});
				const error = await publishRelease(p.io, "77").catch((e: Error) => e);
				expect(p.asked).toEqual([]);
				expect(p.ran).toEqual([]);
				return (error as Error).message;
			};
			const command = /run pnpm release promote --hotfix 0\.1\.1 again$/;
			const gone = await again({ ...hotfix, stageId: STAGE }, []);
			expect(gone).toContain("is no longer on npm");
			expect(gone).toMatch(command);
			const other = await again({ ...hotfix, stageId: STAGE }, [
				{ id: "99999999-8888-4777-8666-555555555555", version: "0.1.1" },
			]);
			expect(other).toContain("staged now");
			expect(other).toMatch(command);
			const nothing = await again(hotfix, []);
			expect(nothing).toContain("staged nothing");
			expect(nothing).toMatch(command);
		});

		it("another failure of npm stage download keeps npm's words", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const p = publishIo(out, {
				...onNpm,
				[`npm stage download ${STAGE}`]: {
					code: 1,
					stderr: "npm error code E401\nnpm error 401 Unauthorized",
				},
			});
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`npm stage download ${STAGE} failed (1): npm error code E401\nnpm error 401 Unauthorized`,
			);
			expect(p.ran).toEqual([]);
		});

		it("never says to reject another run's build when this run's own is gone", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const OTHER = "99999999-8888-4777-8666-555555555555";
			const p = publishIo(out, {
				...onNpm,
				"npm stage list carbonless-review --json": JSON.stringify([
					{ id: OTHER, version: "0.1.0" },
				]),
			});
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`this promote run's staged build of carbonless-review@0.1.0 (${STAGE}) is gone from npm (rejected, for instance); npm has ${OTHER} staged now. If the promote run that staged that one succeeded (its summary shows the id), publish it: pnpm release publish <run-id>. If not, reject that build (npm stage reject <id>), then run pnpm release promote again`,
			);
			expect(p.asked).toEqual([]);
			expect(p.ran).toEqual([]);
		});

		it("refuses a staged version that isn't the tarball promote checked", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const other = join(dir, "other.tgz");
			writeFileSync(other, "not it");
			const p = publishIo(out, { ...onNpm, ...stageDownload(other) });
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				`the staged ${STAGE} is not the tarball promote checked`,
			);
			expect(p.ran).toEqual([]);
			expect(p.asked).toEqual([]);
		});

		it("approved on npmjs.com already: nothing to approve, release-finish starts", async () => {
			const { out, manifest } = artifact({ manifest: { stageId: STAGE } });
			const p = publishIo(out, {
				...onNpm,
				"npm view carbonless-review@0.1.0 dist.integrity": `${manifest.integrity}\n`,
			});
			await publishRelease(p.io, "77");
			expect(p.calls.some((c) => c.startsWith("npm stage"))).toBe(false);
			expect(p.ran).toEqual([]);
			expect(
				p.calls.some((c) => c.startsWith("gh workflow run release-finish.yml")),
			).toBe(true);
		});

		it("a failed approve whose version is live anyway counts as done", async () => {
			const { out } = artifact({ manifest: { stageId: STAGE } });
			const p = publishIo(
				out,
				{
					...onNpm,
					...stageDownload(join(out, "carbonless-review-0.1.0.tgz")),
				},
				{ npmCode: 99 },
			);
			await publishRelease(p.io, "77");
			expect(
				p.calls.some((c) => c.startsWith("gh workflow run release-finish.yml")),
			).toBe(true);
			const failing = publishIo(
				out,
				{
					...onNpm,
					...stageDownload(join(out, "carbonless-review-0.1.0.tgz")),
				},
				{ npmCode: 1 },
			);
			await expect(publishRelease(failing.io, "77")).rejects.toThrow(
				"npm stage approve failed (1)",
			);
		});

		it("a promote run that staged nothing can't be published once the package exists", async () => {
			const { out } = artifact();
			const p = publishIo(out, onNpm);
			await expect(publishRelease(p.io, "77")).rejects.toThrow(
				"promote run 77 staged nothing, and carbonless-review is on npm now",
			);
			expect(p.ran).toEqual([]);
		});

		it("only a stage id npm could have made", () => {
			const { out } = artifact({ manifest: { stageId: "../../x" } });
			expect(() =>
				parseManifest(readFileSync(join(out, "manifest.json"), "utf8")),
			).toThrow("not a promote manifest");
		});
	});

	it("refuses a manifest whose version is not a release", () => {
		const { out } = artifact({ manifest: { version: "0.1.0-rc.5" } });
		expect(() =>
			parseManifest(readFileSync(join(out, "manifest.json"), "utf8")),
		).toThrow("not a promote manifest");
	});

	it("a version npm has with this tarball isn't published again; finish still starts", async () => {
		const { out, manifest } = artifact();
		const p = publishIo(out, {
			"npm view carbonless-review@0.1.0 dist.integrity": `${manifest.integrity}\n`,
		});
		await publishRelease(p.io, "77");
		expect(p.ran).toEqual([]);
		expect(p.lines.join("\n")).toContain("not published again");
		expect(
			p.calls.some((c) => c.startsWith("gh workflow run release-finish.yml")),
		).toBe(true);
	});

	it("a version npm has with another tarball fails", async () => {
		const { out } = artifact();
		const p = publishIo(out, {
			"npm view carbonless-review@0.1.0 dist.integrity": "sha512-b3RoZXI=\n",
		});
		await expect(publishRelease(p.io, "77")).rejects.toThrow(
			"already on npm with another tarball",
		);
		expect(p.ran).toEqual([]);
	});

	it("does nothing without a yes; a failed npm publish starts nothing and says how to retry", async () => {
		const { out } = artifact();
		const no = publishIo(out, {}, { answer: false });
		await publishRelease(no.io, "77");
		expect(no.ran).toEqual([]);
		expect(no.calls.some((c) => c.startsWith("gh workflow run"))).toBe(false);

		const failing = publishIo(out, {}, { npmCode: 1 });
		await expect(publishRelease(failing.io, "77")).rejects.toThrow(
			"run pnpm release publish 77 again",
		);
		expect(failing.calls.some((c) => c.startsWith("gh workflow run"))).toBe(
			false,
		);
		await expect(publishRelease(failing.io, "77; rm")).rejects.toThrow(
			"not a run id",
		);
	});
});

/**
 * Running dependency code: a package manager installing or running
 * packages, or anything from node_modules. Only `npm install -g npm@X.Y.Z`
 * (npm itself, pinned) is allowed, and `pnpm release promote|publish` as
 * text (the summaries name the owner's commands).
 */
const DEPENDENCY_CODE =
	/\bpnpm\b(?! release (promote|publish)\b)|\b(yarn|npx|tsx|bun|bunx)\b|\bnpm (ci|exec|x|run|run-script|test|start|i|add|install(?! -g npm@\d+\.\d+\.\d+\b))\b|node_modules/;

/** Every `run:` value of a workflow: its line and the lines nested under it. */
function runValues(text: string): string[] {
	const out: string[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const m = /^(\s*(?:- )?)run: /.exec(lines[i] ?? "");
		if (!m) continue;
		const indent = (m[1] ?? "").length;
		const value = [lines[i] ?? ""];
		while (
			i + 1 < lines.length &&
			((lines[i + 1] ?? "").trim() === "" ||
				(lines[i + 1] ?? "").search(/\S/) > indent)
		) {
			value.push(lines[++i] ?? "");
		}
		out.push(value.join("\n"));
	}
	return out;
}

/** A job's text without its comment lines. */
const code = (job: string) =>
	job
		.split("\n")
		.filter((line) => !line.trim().startsWith("#"))
		.join("\n");

/** A workflow file's text. */
const workflow = (file: string) =>
	readFileSync(join(import.meta.dirname, "../.github/workflows", file), "utf8");

/** A workflow's jobs, as [name, text]. */
function jobs(text: string): [string, string][] {
	const body = text.slice(text.indexOf("\njobs:\n") + 7);
	const parts = body.split(/^ {2}([\w-]+):$/m);
	const out: [string, string][] = [];
	for (let i = 1; i < parts.length; i += 2) {
		out.push([parts[i] ?? "", parts[i + 1] ?? ""]);
	}
	return out;
}

/** A job's `if:` expression (folded or on one line), "" without one. */
const ifOf = (job: string) => {
	const m = /^ {4}if: >-\n((?: {6}.*\n?)+)|^ {4}if: (.*)$/m.exec(code(job));
	if (!m) return "";
	return (m[1] ?? m[2] ?? "")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)
		.join(" ");
};

/** An expression's top-level `&&` terms; throws on a top-level `||`. */
function conjuncts(expr: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let quoted = false;
	let term = "";
	for (let i = 0; i < expr.length; i++) {
		const ch = expr[i];
		const two = expr.slice(i, i + 2);
		if (ch === "'") quoted = !quoted;
		else if (!quoted && ch === "(") depth++;
		else if (!quoted && ch === ")") depth--;
		else if (!quoted && depth === 0 && two === "||") {
			throw new Error(`a top-level || in ${expr}`);
		} else if (!quoted && depth === 0 && two === "&&") {
			out.push(term.trim());
			term = "";
			i++;
			continue;
		}
		term += ch;
	}
	out.push(term.trim());
	return out;
}

/** How a workflow_run job checks out the commit CI ran. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
const HEAD_SHA = "ref: ${{ github.event.workflow_run.head_sha }}";

/** What every run of these jobs must be: each a top-level conjunct. */
const WORKFLOW_RUN_GUARD = [
	"github.event_name == 'workflow_run'",
	"github.event.workflow_run.event == 'push'",
	"github.event.workflow_run.head_repository.full_name == github.repository",
];
const DISPATCH_GUARD = [
	"github.event_name == 'workflow_dispatch'",
	"github.ref == 'refs/heads/master'",
];
const RELEASE_GUARDS: Record<string, string[]> = {
	"rc-notes": WORKFLOW_RUN_GUARD,
	"rc-build": WORKFLOW_RUN_GUARD,
	"rc-publish": WORKFLOW_RUN_GUARD,
	"promote-ci": DISPATCH_GUARD,
	"promote-check": DISPATCH_GUARD,
	"promote-stage": DISPATCH_GUARD,
	fixup: DISPATCH_GUARD,
};

/**
 * Where a workflow's jobs aren't guarded as `guards` says: every job is
 * listed, its own `if` has each guard as a top-level conjunct (no `||` can
 * undo it), and a workflow_run job checks out the commit CI ran, never a
 * branch name (a fork's PR branch may be called master).
 */
function guardProblems(
	text: string,
	guards: Record<string, string[]>,
): string[] {
	const problems: string[] = [];
	const found = jobs(text);
	expect(found.map(([name]) => name).sort()).toEqual(
		Object.keys(guards).sort(),
	);
	for (const [name, job] of found) {
		let terms: string[];
		try {
			terms = conjuncts(ifOf(job));
		} catch (error) {
			problems.push(`${name}: ${(error as Error).message}`);
			continue;
		}
		for (const g of guards[name] ?? []) {
			if (!terms.includes(g)) {
				const what = /head_repository|github\.ref|event_name|event ==/.exec(
					g,
				)?.[0];
				problems.push(`${name}: no ${what} conjunct (${g})`);
			}
		}
		if (guards[name] === WORKFLOW_RUN_GUARD) {
			const sha = HEAD_SHA;
			const checkouts = code(job).split("actions/checkout@").length - 1;
			const pinned = code(job).split(sha).length - 1;
			if (checkouts !== pinned || /head_branch/.test(code(job))) {
				problems.push(`${name}: checks out something other than ${sha}`);
			}
		}
	}
	return problems;
}

describe("release-finish: each step only once", () => {
	const SHA = "a".repeat(40);
	const manifest = {
		version: "0.1.0",
		tag: "v0.1.0-rc.5",
		sha: SHA,
		sha256: "0".repeat(64),
		integrity: "sha512-cmVsZWFzZQ==",
		next: "minor" as const,
		tarball: "carbonless-review-0.1.0.tgz",
	};
	const finishIo = (
		integrity: string | null,
		tagAt?: string,
		handlers: Parameters<typeof fakeIo>[0] = {},
	) =>
		fakeIo({
			"npm view carbonless-review@0.1.0 dist.integrity":
				integrity === null ? NPM_404 : `${integrity}\n`,
			"git rev-parse -q --verify refs/tags/v0.1.0^{commit}":
				tagAt === undefined ? { code: 1 } : `${tagAt}\n`,
			"git rev-parse -q --verify refs/tags/v0.1.0-rc.5^{commit}": `${SHA}\n`,
			"git merge-base --is-ancestor": "",
			...handlers,
		}).io;

	it("fails unless npm has the release with the promote run's tarball", async () => {
		await expect(
			finishPlan(finishIo(null), "0.1.0", manifest, "0.1.0"),
		).rejects.toThrow(
			"npm doesn't show carbonless-review@0.1.0 yet: start release-finish again",
		);
		await expect(
			finishPlan(finishIo("sha512-b3RoZXI="), "0.1.0", manifest, "0.1.0"),
		).rejects.toThrow("is another tarball");
		await expect(
			finishPlan(finishIo(manifest.integrity), "0.2.0", manifest, "0.1.0"),
		).rejects.toThrow("released 0.1.0, not 0.2.0");
	});

	it("refuses a manifest whose tag isn't at its commit, or whose commit isn't on master", async () => {
		await expect(
			finishPlan(
				finishIo(manifest.integrity, undefined, {
					"git rev-parse -q --verify refs/tags/v0.1.0-rc.5^{commit}": `${"e".repeat(40)}\n`,
				}),
				"0.1.0",
				manifest,
				"0.1.0",
			),
		).rejects.toThrow(/v0\.1\.0-rc\.5 is not at a{40} here \(e{40}\)/);
		await expect(
			finishPlan(
				finishIo(manifest.integrity, undefined, {
					"git merge-base --is-ancestor": { code: 1 },
				}),
				"0.1.0",
				manifest,
				"0.1.0",
			),
		).rejects.toThrow(/a{40} is not on master/);
	});

	it("waits for the registry to show the release before failing", async () => {
		let reads = 0;
		const sleeps: number[] = [];
		const io = finishIo(null, undefined, {
			"npm view carbonless-review@0.1.0 dist.integrity": () =>
				reads++ < 2 ? NPM_404 : `${manifest.integrity}\n`,
		});
		io.sleep = async (ms) => {
			sleeps.push(ms);
		};
		expect(await finishPlan(io, "0.1.0", manifest, "0.1.0")).toEqual({
			pushTag: true,
			nextPr: true,
		});
		expect(sleeps).toEqual([15_000, 15_000]);
	});

	it("pushes the tag once, refuses one elsewhere, and opens the next PR only while master is still on the release", async () => {
		expect(
			await finishPlan(
				finishIo(manifest.integrity),
				"0.1.0",
				manifest,
				"0.1.0",
			),
		).toEqual({ pushTag: true, nextPr: true });
		expect(
			await finishPlan(
				finishIo(manifest.integrity, SHA),
				"0.1.0",
				manifest,
				"0.1.0",
			),
		).toEqual({ pushTag: false, nextPr: true });
		expect(
			await finishPlan(
				finishIo(manifest.integrity, SHA),
				"0.1.0",
				manifest,
				"0.2.0",
			),
		).toEqual({ pushTag: false, nextPr: false });
		await expect(
			finishPlan(
				finishIo(manifest.integrity, "b".repeat(40)),
				"0.1.0",
				manifest,
				"0.1.0",
			),
		).rejects.toThrow(/v0\.1\.0 is at b{40}, not a{40}/);
	});

	it("each workflow step it plans is skipped when the plan says done", () => {
		const wf = workflow("release-finish.yml");
		expect(wf).toContain("if: steps.plan.outputs.push_tag == 'true'");
		expect(wf).toContain("if: steps.plan.outputs.next_pr == 'true'");
		// The run is checked before its artifact is used.
		expect(wf.indexOf('ci:check-run "$RUN"')).toBeGreaterThan(-1);
		expect(wf.indexOf('ci:check-run "$RUN"')).toBeLessThan(
			wf.indexOf("actions/download-artifact"),
		);
		// A rerun never force-pushes over an existing next branch.
		expect(wf).not.toContain("--force");
		expect(wf).toContain('git ls-remote --exit-code --heads origin "$branch"');
		// rc moves through release.yml (the registered trusted publisher).
		expect(wf).toContain(
			'gh workflow run release.yml --repo "$GITHUB_REPOSITORY" --ref master -f mode=fixup -f version="$VERSION"',
		);
		expect(wf).not.toMatch(/npm (publish|dist-tag|stage)/);
		const promote = jobs(workflow("release.yml"))
			.filter(([name]) => name.startsWith("promote-"))
			.map(([, text]) => text)
			.join("\n");
		const release = workflow("release.yml");
		// What the owner approves is named on the run and in its summary.
		expect(release).toContain(
			"inputs.mode == 'promote' && format('Promote {0} (next {1})', inputs.rc || 'the newest RC', inputs.next)",
		);
		expect(promote).toContain(
			'for (const k of ["version", "tag", "hotfix", "sha", "sha256", "integrity", "next", "tarball"])',
		);
		expect(promote).toContain("pnpm release publish $GITHUB_RUN_ID");
		// A release is only staged (latest, fixed at stage time); never published.
		expect(promote).toContain(
			'npm stage publish "$TGZ" --tag latest --access public --json',
		);
		expect(promote).not.toMatch(/npm publish|npm dist-tag/);
	});

	it("the OIDC jobs check the tarball's own package.json, and promote stages once per version", () => {
		const byName = new Map(jobs(workflow("release.yml")));
		const rc = byName.get("rc-publish") ?? "";
		const stage = byName.get("promote-stage") ?? "";
		// The name, the exact version and no publishConfig, before npm sees it.
		for (const [job, before] of [
			[rc, 'npm publish "$TGZ"'],
			[stage, 'npm stage publish "$TGZ"'],
		] as const) {
			const check = job.indexOf("package/package.json");
			expect(check).toBeGreaterThan(-1);
			expect(check).toBeLessThan(job.indexOf(before));
			expect(job).toContain("publishConfig");
		}
		expect(rc).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell text
			'p.version === process.argv[1] ? "" : `version ${p.version}`',
		);
		expect(stage).toContain(
			'p.name !== "carbonless-review" || p.version !== m.version || p.publishConfig !== undefined',
		);
		// npm stage list needs the owner's login, not OIDC: CI doesn't try it
		// (pnpm release publish checks for a second staged entry). The stage
		// id is parsed as JSON, not grepped (M3), and shown at once.
		expect(code(stage)).not.toContain("npm stage list");
		expect(stage).toContain('(o["carbonless-review"] ?? o).stageId');
		expect(stage).not.toContain("grep -oE");
		// The two node snippets, run as they are in the workflow.
		const snippet = (after: string) => {
			const start = stage.indexOf(after) + after.length;
			return stage.slice(start, stage.indexOf("'", start));
		};
		const run = (code: string, ...args: string[]) =>
			execFileSync(process.execPath, ["-e", code, ...args], {
				encoding: "utf8",
			}).trim();
		const stageIdOf = snippet(`id="$(node -e '`);
		const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
		expect(
			run(stageIdOf, JSON.stringify({ "carbonless-review": { stageId: id } })),
		).toBe(id);
		expect(
			run(
				stageIdOf,
				JSON.stringify({ "carbonless-review": { stageId: "x; rm" } }),
			),
		).toBe("");
		// npm runs outside the checkout in the OIDC jobs: no project .npmrc.
		for (const [name, job] of byName) {
			if (!/id-token: write/.test(job)) continue;
			for (const step of job.split(/\n(?= {6}- )/)) {
				if (!step.startsWith("      - ")) continue; // the job's header
				const body = code(step);
				if (
					/\bnpm (install|i|publish|view|dist-tag|stage)\b|rc-fixup\.mjs/.test(
						body,
					)
				) {
					expect(step, `${name}`).toContain(
						// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
						"working-directory: ${{ runner.temp }}\n",
					);
				}
			}
		}
		// Step outputs reach run: through env, never pasted into scripts.
		for (const file of ["release.yml", "release-finish.yml"]) {
			const runs = runValues(workflow(file));
			expect(runs.length, file).toBeGreaterThan(5);
			for (const run of runs) expect(run, file).not.toContain("${{");
		}
	});

	it("promote checks CI passed in a job of its own, smoke-tests the release tarball, and doesn't run the suite again", () => {
		const byName = new Map(jobs(workflow("release.yml")));
		const ci = code(byName.get("promote-ci") ?? "");
		const job = code(byName.get("promote-check") ?? "");
		expect(ci).not.toBe("");
		expect(job).not.toBe("");
		/** A job's permissions, without comments. */
		const permissions = (text: string) =>
			/^ {4}permissions:\n((?: {6}.*\n)+)/m
				.exec(text)?.[1]
				?.replace(/ +#.*$/gm, "");
		// Least privilege: only promote-ci reads CI's runs.
		expect(permissions(ci)).toBe(
			"      contents: read\n      actions: read\n      pull-requests: read\n",
		);
		expect(permissions(job)).toBe("      contents: read\n");
		expect(job).toMatch(/^ {4}needs: promote-ci$/m);
		/** Each text's index in `text`, which must be increasing. */
		const inOrder = (text: string, parts: string[]) => {
			const at = parts.map((part) => {
				const i = text.indexOf(part);
				expect(i, part).toBeGreaterThan(-1);
				return i;
			});
			expect(at).toEqual([...at].sort((a, b) => a - b));
		};
		// promote-ci: git, then gh with the token, then the dependency-free
		// judge. No install, no dependency code at all.
		expect(ci).not.toMatch(DEPENDENCY_CODE);
		inOrder(ci, [
			"actions/checkout@",
			'git rev-parse --verify --quiet "refs/tags/$tag^{commit}"',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
			"GH_TOKEN: ${{ github.token }}",
			"actions/workflows/ci.yml/runs?head_sha=$RC_SHA&event=push&branch=master",
			'node scripts/ci-passed.mjs "$RC_SHA" "$RUNNER_TEMP/ci-runs.json"',
			// Only the verdict passes, not a silent exit 0.
			'[[ "$out" == "CI passed on $RC_SHA ("* ]] || {',
		]);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
		expect(ci).toContain("tag: ${{ steps.rc.outputs.tag }}");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
		expect(ci).toContain("sha: ${{ steps.rc.outputs.sha }}");
		// promote-check: no token, no lint, typecheck, unit tests or
		// Playwright (CI ran them).
		expect(job).not.toMatch(/github\.token|GITHUB_TOKEN|\bgh /);
		const runs = runValues(job).join("\n");
		expect(runs).not.toMatch(
			/pnpm (lint|typecheck|test|test:e2e|test:pack|verify)\b|playwright|vitest/,
		);
		expect(job).not.toMatch(/playwright-report|test-results/);
		// In order: plan, the RC promote-ci checked (same tag and commit), the
		// RC's install, pack (hashed), the smoke test on that very tarball,
		// the manifest of the unchanged file.
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
		expect(job).toContain("CI_TAG: ${{ needs.promote-ci.outputs.tag }}");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
		expect(job).toContain("CI_SHA: ${{ needs.promote-ci.outputs.sha }}");
		inOrder(job, [
			"ci:promote-plan",
			'git worktree add --detach "$RC_DIR"',
			'if [[ "$SOURCE" != "$CI_TAG" || "$sha" != "$CI_SHA" ]]; then',
			"name: Install the RC",
			"ci:set-version",
			'pnpm pack --pack-destination "$out"',
			'echo "TGZ=$tgz" >>"$GITHUB_ENV"',
			'PACKED_SHA256=$(sha256sum "$tgz"',
			'node scripts/pack-smoke.mjs "$TGZ"',
			'ci:manifest "$TGZ"',
			'"$out/manifest.json" "$PACKED_SHA256"',
			"name: checked",
		]);
		// CI runs the smoke test's tarball mode, as promote does.
		inOrder(code(workflow("ci.yml")), [
			'pnpm pack --pack-destination "$RUNNER_TEMP/pack"',
			'node scripts/pack-smoke.mjs "$RUNNER_TEMP"/pack/carbonless-review-*.tgz',
		]);
	});

	it("in the release workflow the token reaches no step that runs repo or dependency code, nor one after such a step", () => {
		/** Repository or dependency code. */
		const REPO_CODE = new RegExp(
			`${DEPENDENCY_CODE.source}|scripts/|\\buses: \\./`,
		);
		/** A job's steps (its header, before `steps:`, apart). */
		const parts = (job: string) => {
			const [header = "", ...steps] = job.split(/\n(?= {6}- )/);
			return { header, steps };
		};
		/** Where the token is in a workflow, or isn't where it may be. */
		const problems = (text: string) => {
			const out: string[] = [];
			const top = text.slice(0, text.indexOf("\njobs:\n"));
			if (/github\.token|GITHUB_TOKEN/.test(code(top))) {
				out.push("workflow: a token outside a step");
			}
			for (const [name, job] of jobs(text)) {
				const { header, steps } = parts(job);
				if (/github\.token|GITHUB_TOKEN/.test(code(header))) {
					out.push(`${name}: a token in the job's env`);
				}
				let ranCode = false;
				for (const step of steps) {
					const body = code(step);
					const token = /github\.token|GITHUB_TOKEN/.test(body);
					if (token && REPO_CODE.test(body)) {
						out.push(`${name}: a token next to repo code`);
					}
					if (token && ranCode) {
						out.push(`${name}: a token after repo code ran`);
					}
					// Nothing a token step writes for later steps can carry it:
					// no $GITHUB_ENV or $GITHUB_PATH at all, and no output line
					// that mentions the token's variable (or the auth built from it).
					if (token) {
						const vars = [
							...body.matchAll(/^\s+(\w+): \$\{\{ github\.token \}\}/gm),
						].map((m) => m[1]);
						const secret = new RegExp(
							`\\$\\{?(${[...vars, "auth"].join("|")})\\b`,
						);
						for (const line of body.split("\n")) {
							if (/GITHUB_ENV|GITHUB_PATH/.test(line)) {
								out.push(
									`${name}: a token step writes $GITHUB_ENV or $GITHUB_PATH`,
								);
							} else if (/GITHUB_OUTPUT/.test(line) && secret.test(line)) {
								out.push(
									`${name}: a token step writes the token to $GITHUB_OUTPUT`,
								);
							}
						}
					}
					if (REPO_CODE.test(body)) ranCode = true;
				}
			}
			return out;
		};
		const release = workflow("release.yml");
		expect(problems(release)).toEqual([]);
		const withToken = jobs(release)
			.filter(([, job]) => /github\.token/.test(code(job)))
			.map(([name]) => name)
			.sort();
		expect(withToken).toEqual([
			"promote-ci",
			"rc-build",
			"rc-notes",
			"rc-publish",
		]);
		// The check catches each way a token could reach repo code.
		const ciPassed = "      - name: CI passed on the RC's commit\n";
		const ghApi = '            >"$RUNNER_TEMP/ci-runs.json"\n';
		const tip = '            echo "publish=true" >>"$GITHUB_OUTPUT"\n';
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
		const checkEnv = "      NEXT_INPUT: ${{ inputs.next }}\n";
		const install =
			"      - name: Install the RC\n        # What builds the tarball (prepack); nothing of the suite runs.\n";
		for (const [mutated, problem] of [
			[
				release.replace(
					checkEnv,
					`${checkEnv}      GH_TOKEN: \${{ github.token }}\n`,
				),
				"promote-check: a token in the job's env",
			],
			[
				release.replace(
					"permissions:\n  contents: read\n",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
					"permissions:\n  contents: read\nenv:\n  GH_TOKEN: ${{ github.token }}\n",
				),
				"workflow: a token outside a step",
			],
			[
				release.replace(
					ciPassed,
					`${ciPassed}        env:\n          GH_TOKEN: \${{ github.token }}\n`,
				),
				"promote-ci: a token next to repo code",
			],
			[
				release.replace(
					ghApi,
					`${ghApi}          echo "GH_TOKEN=$GH_TOKEN" >>"$GITHUB_ENV"\n`,
				),
				"promote-ci: a token step writes $GITHUB_ENV or $GITHUB_PATH",
			],
			[
				release.replace(
					tip,
					`${tip}            echo "t=$TOKEN" >>"$GITHUB_OUTPUT"\n`,
				),
				"rc-build: a token step writes the token to $GITHUB_OUTPUT",
			],
			[
				release.replace(
					install,
					`      - name: gh\n        env:\n          GH_TOKEN: \${{ github.token }}\n        run: gh api user\n${install}`,
				),
				"promote-check: a token after repo code ran",
			],
		] as const) {
			expect(mutated).not.toBe(release);
			expect(problems(mutated)).toContain(problem);
		}
	});

	it("every run: script parses: bash -n, and each `node -e '…'` body as JavaScript", () => {
		const files = readdirSync(
			join(import.meta.dirname, "../.github/workflows"),
		).filter((f) => f.endsWith(".yml"));
		for (const file of files) {
			for (const run of runValues(workflow(file))) {
				const [head = "", ...rest] = run.split("\n");
				const inline = head.replace(/^\s*(?:- )?run: /, "");
				const lines = inline === "|" ? rest : [inline];
				const indent = Math.min(
					...lines.filter((l) => l.trim()).map((l) => l.search(/\S/)),
				);
				const script = lines.map((l) => l.slice(indent)).join("\n");
				// A quote inside a single-quoted `node -e` body ends it early.
				expect(
					() => execFileSync("bash", ["-n"], { input: script, stdio: "pipe" }),
					`${file}: ${head.trim()}\n${script}`,
				).not.toThrow();
				for (const [, body] of script.matchAll(/node -e '([^']*)'/g)) {
					expect(
						() => new Script(body ?? ""),
						`${file}: node -e\n${body}`,
					).not.toThrow();
				}
			}
		}
	});

	it("the release gate (CAR-191): its own workflow, PRs to master only, installs nothing, the token in one step before any repository code; its steps as the runner runs them", {
		timeout: GIT_TEST_TIMEOUTS.testTimeout,
	}, () => {
		const wf = workflow("release-gate.yml");
		const on = code(
			wf.slice(
				wf.indexOf("\non:\n"),
				wf.search(/\n(permissions|concurrency|jobs):/),
			),
		);
		// edited: a PR retargeted to master (its base merged) runs it too.
		expect(on.trim()).toBe(
			"on:\n  pull_request:\n    types: [opened, synchronize, reopened, edited]\n    branches: [master]",
		);
		expect(code(wf)).toMatch(/^permissions:\n {2}contents: read\n/m);
		const all = new Map(jobs(wf));
		expect([...all.keys()]).toEqual(["release-gate"]);
		const gate = all.get("release-gate") ?? "";
		expect(ifOf(gate)).toBe("github.base_ref == 'master'");
		expect(code(gate)).toMatch(
			/^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read\b/m,
		);
		expect(code(wf)).not.toMatch(DEPENDENCY_CODE);
		expect(code(wf)).not.toMatch(
			/setup-node|action-setup|: write\b|id-token|environment:/,
		);
		for (const uses of wf.match(/uses: \S+/g) ?? []) {
			expect(uses).toMatch(/@[0-9a-f]{40}$/);
		}
		expect(gate).toContain("persist-credentials: false");
		const steps = code(gate)
			.split(/\n(?= {6}- )/)
			.slice(1);
		const withToken = steps.filter((st) => /github\.token|GH_TOKEN/.test(st));
		expect(withToken).toHaveLength(1);
		const tokenAt = steps.indexOf(withToken[0] ?? "");
		const nodeAt = steps.findIndex((st) => /\bnode /.test(st));
		expect(tokenAt).toBeGreaterThan(-1);
		expect(nodeAt).toBeGreaterThan(tokenAt);
		// The head reaches the script through env, never pasted into run:.
		for (const run of runValues(gate)) expect(run).not.toContain("${{");
		// CI's jobs still get no token (the note at the top of ci.yml).
		for (const [name, job] of jobs(workflow("ci.yml"))) {
			expect(code(job), name).not.toMatch(
				/github\.token|GH_TOKEN|GITHUB_TOKEN/,
			);
		}

		// Both steps' scripts, with a fake gh answering from fixtures.
		const script = (st: string) =>
			(runValues(st)[0] ?? "")
				.replace(/^\s*(?:- )?run: (\|\n)?/, "")
				.replace(/^ {10}/gm, "");
		const [ask, judge] = [
			script(withToken[0] ?? ""),
			script(steps[nodeAt] ?? ""),
		];
		const dir = mkdtempSync(join(tmpdir(), "crb-gate-wf-"));
		try {
			const bin = join(dir, "bin");
			mkdirSync(bin);
			writeFileSync(
				join(bin, "gh"),
				`#!/usr/bin/env bash
echo "$*" >>"${dir}/calls"
case "$*" in
  *contents/package.json?ref=master) cat "${dir}/package.json" ;;
  *matching-refs/tags/v) cat "${dir}/tags.json" ;;
  *"/pulls?state=open&base=master&per_page=100") cat "${dir}/pulls.json" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
				{ mode: 0o755 },
			);
			const temp = join(dir, "runner");
			mkdirSync(temp);
			const env = {
				...process.env,
				PATH: `${bin}:${process.env.PATH}`,
				RUNNER_TEMP: temp,
				GITHUB_REPOSITORY: "owner/repo",
				GH_TOKEN: "x",
			};
			const bash = (text: string, more: Record<string, string> = {}) => {
				try {
					execFileSync(
						"bash",
						["--noprofile", "--norc", "-eo", "pipefail", "-c", text],
						{
							cwd: join(import.meta.dirname, ".."),
							stdio: "pipe",
							env: { ...env, ...more },
						},
					);
					return 0;
				} catch (error) {
					return (error as { status?: number }).status ?? -1;
				}
			};
			const answers = (version: string, ...tags: string[]) => {
				writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
				writeFileSync(
					join(dir, "tags.json"),
					JSON.stringify([tags.map((t) => ({ ref: `refs/tags/${t}` }))]),
				);
				writeFileSync(
					join(dir, "pulls.json"),
					JSON.stringify([[pullOf(9, "car-9-x"), pullOf(12, "next/0.2.0")]]),
				);
			};
			const pr = (n: string, ref: string, repo = "owner/repo") => ({
				PR_NUMBER: n,
				HEAD_REF: ref,
				HEAD_REPO: repo,
			});
			answers("0.1.0", "v0.1.0-rc.5", "v0.1.0");
			expect(bash(ask)).toBe(0);
			expect(bash(judge, pr("9", "car-9-x"))).toBe(1);
			expect(bash(judge, pr("12", "next/0.2.0"))).toBe(0);
			expect(bash(judge, pr("30", "next/0.2.0", "fork/repo"))).toBe(1);
			// The next PR merged: asking again (a rerun) passes the same PR.
			answers("0.2.0", "v0.1.0");
			expect(bash(ask)).toBe(0);
			expect(bash(judge, pr("9", "car-9-x"))).toBe(0);
			expect(readFileSync(join(dir, "calls"), "utf8")).toContain(
				"api --paginate --slurp repos/owner/repo/git/matching-refs/tags/v",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("release-finish reruns every open PR's newest release-gate run once the next PR is open (CAR-191: no green from before the release)", {
		timeout: GIT_TEST_TIMEOUTS.testTimeout,
	}, () => {
		const finish =
			new Map(jobs(workflow("release-finish.yml"))).get("finish") ?? "";
		const steps = finish.split(/\n(?= {6}- )/);
		const at = steps.findIndex((st) =>
			st.includes("name: Rerun open PRs' release gate"),
		);
		expect(at).toBeGreaterThan(
			steps.findIndex((st) =>
				st.includes("name: Next version and changelog PR"),
			),
		);
		const step = steps[at] ?? "";
		// Every time (a rerun of release-finish too), with the job's token,
		// even when a step before it failed (CAR-242: the published notes,
		// the next PR): only a cancel skips it.
		expect(at).toBeGreaterThan(
			steps.findIndex((st) => st.includes("name: The published release notes")),
		);
		expect(step.match(/^ {8}if:.*$/gm)).toEqual([
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
			"        if: ${{ !cancelled() }}",
		]);
		expect(step).toMatch(/GH_TOKEN: \$\{\{ github\.token \}\}/);
		expect(code(workflow("release-finish.yml"))).toMatch(
			/^ {2}actions: write\b/m,
		);
		const script = (runValues(step)[0] ?? "")
			.replace(/^\s*run: \|\n/, "")
			.replace(/^ {10}/gm, "");
		const A = "a".repeat(40);
		const B = "b".repeat(40);
		const C = "c".repeat(40);
		const dir = mkdtempSync(join(tmpdir(), "crb-gate-rerun-"));
		try {
			writeFileSync(
				join(dir, "gh"),
				`#!/usr/bin/env bash
echo "$*" >>"${dir}/calls"
case "$*" in
  *"/pulls?state=open&base=master&per_page=100"*) printf '9 ${A}\\n12 ${B}\\n13 ${C}\\n14 not-a-sha\\n' ;;
  *"head_sha=${A}"*) echo 111 ;;
  *"head_sha=${B}"*) echo ;;
  *"head_sha=${C}"*) echo 333 ;;
  *"runs/111/rerun") echo '{}' ;;
  *"runs/333/rerun") echo "HTTP 403: This workflow is already running" >&2; exit 1 ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
				{ mode: 0o755 },
			);
			const out = execFileSync(
				"bash",
				["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
				{
					encoding: "utf8",
					stdio: "pipe",
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH}`,
						GITHUB_REPOSITORY: "owner/repo",
						GH_TOKEN: "x",
					},
				},
			);
			expect(out.trim().split("\n")).toEqual([
				"#9: release-gate rerun (111)",
				"#12: no release-gate run",
				"::warning::#13: could not rerun release-gate run 333 (still running?): rerun it by hand",
			]);
			const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
			expect(calls.filter((c) => c.startsWith("api -X POST"))).toEqual([
				"api -X POST repos/owner/repo/actions/runs/111/rerun",
				"api -X POST repos/owner/repo/actions/runs/333/rerun",
			]);
			// A malformed answer reaches no URL.
			expect(calls.some((c) => c.includes("not-a-sha"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("release notes (CAR-192, CAR-242): no Linear in any workflow but the release-note check's; promote-check checks the input notes with no token and packs them; release-finish takes the published notes; its GitHub release has the token only where it calls gh", () => {
		const files = readdirSync(
			join(import.meta.dirname, "../.github/workflows"),
		).filter((f) => f.endsWith(".yml"));
		for (const file of files) {
			// Linear is read only where its key is: no key in CI but the
			// release-note check's (CAR-211: read only, one step, master's
			// code; scripts/release-notes.test.ts checks that workflow), and
			// no other workflow gains a secret of any kind. And release.yml's
			// rc-notes job (CAR-321: the same environment and key, one step;
			// "an RC's notes so far" below checks it): no other job of it.
			// The extension's store credentials are in extension-release.yml's
			// submit job alone (CAR-370; checked below).
			if (file === "release-note.yml") continue;
			const text = code(workflow(file));
			const without = (job: string) =>
				text.slice(0, text.indexOf("\njobs:\n")) +
				jobs(text)
					.filter(([name]) => name !== job)
					.map(([, j]) => j)
					.join("\n");
			const rest =
				file === "release.yml"
					? without("rc-notes")
					: file === "extension-release.yml"
						? without("submit")
						: text;
			expect(rest, file).not.toMatch(/linear/i);
			expect(rest, file).not.toMatch(/\bsecrets\./);
		}
		const check = code(
			new Map(jobs(workflow("release.yml"))).get("promote-check") ?? "",
		);
		const steps = check.split(/\n(?= {6}- )/);
		const notes = steps.find((st) =>
			st.includes("name: Release notes cover the release"),
		);
		expect(notes).toContain(
			'pnpm exec tsx scripts/release.ts ci:notes-input "$RELEASE" "$RC_SHA" "$RUNNER_TEMP/release-notes.json" | tee -a "$GITHUB_STEP_SUMMARY"',
		);
		// The input reaches it as a variable, in that step alone.
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
		expect(notes).toContain("NOTES_INPUT: ${{ inputs.notes }}");
		expect(check.match(/inputs\.notes/g)).toHaveLength(1);
		expect(workflow("release.yml")).toMatch(
			/\n {6}notes:\n {8}description: "promote: the release notes, gzip\+base64 [^\n]*"\n {8}required: false\n {8}default: ""\n/,
		);
		// After the RC it checks is planned and pinned, before anything is built.
		expect(check.indexOf("ci:notes-input")).toBeGreaterThan(
			check.indexOf(
				'if [[ "$SOURCE" != "$CI_TAG" || "$sha" != "$CI_SHA" ]]; then',
			),
		);
		expect(check.indexOf("ci:notes-input")).toBeLessThan(
			check.indexOf("name: Install the RC"),
		);
		// The checked notes are what the package carries.
		expect(check).toContain(
			'pnpm exec tsx scripts/release.ts ci:set-version "$RELEASE" "$RC_DIR" "$RUNNER_TEMP/release-notes.json"',
		);
		const finish = code(
			new Map(jobs(workflow("release-finish.yml"))).get("finish") ?? "",
		).split(/\n(?= {6}- )/);
		const at = (name: string) =>
			finish.findIndex((st) => st.includes(`name: ${name}`));
		const body = finish[at("The GitHub release's text")] ?? "";
		const release = finish[at("GitHub release")] ?? "";
		expect(body).toContain(
			'pnpm exec tsx scripts/release.ts ci:release-body "$VERSION" "$SHA" "$RUNNER_TEMP/release-notes.json" >"$RUNNER_TEMP/release-body.md"',
		);
		// The published notes (CAR-242), read with no token before the
		// "next" PR and the GitHub release use them.
		const published = finish[at("The published release notes")] ?? "";
		expect(published).toContain(
			'pnpm exec tsx scripts/release.ts ci:published-notes "$VERSION" "$RUNNER_TEMP/release" "$RUNNER_TEMP/release-notes.json"',
		);
		expect(published).not.toMatch(/token|GH_TOKEN/i);
		expect(at("Plan")).toBeLessThan(at("The published release notes"));
		expect(at("The published release notes")).toBeLessThan(
			at("Next version and changelog PR"),
		);
		expect(body).not.toMatch(/token|GH_TOKEN/i);
		expect(release).toMatch(/GH_TOKEN: \$\{\{ github\.token \}\}/);
		// gh only: no repository or dependency code with the token.
		expect(release).not.toMatch(/pnpm|tsx|node |scripts\//);
		expect(release).toContain(
			'gh release create "v$VERSION" --repo "$GITHUB_REPOSITORY" --verify-tag --title "v$VERSION" --notes-file "$RUNNER_TEMP/release-body.md"',
		);
		// A rerun leaves the release alone.
		expect(release).toContain('if gh release view "v$VERSION"');
		// The tag is on origin first (--verify-tag), the body before the release.
		expect(at("Tag")).toBeLessThan(at("The GitHub release's text"));
		expect(at("The GitHub release's text")).toBeLessThan(at("GitHub release"));
		// After what the freeze waits on (rc, the "next" PR, the gate
		// reruns): a failure there holds none of it up.
		for (const before of [
			"rc up to the release",
			"Next version and changelog PR",
			"Rerun open PRs' release gate",
		]) {
			expect(at(before), before).toBeGreaterThan(-1);
			expect(at(before), before).toBeLessThan(at("The GitHub release's text"));
		}
		// Then only a hotfix's port PR (after the release: a refused push
		// never holds it up), and the summary.
		expect(at("GitHub release")).toBe(at("Summary") - 2);
		expect(at("A hotfix's fix and changelog to master (the port PR)")).toBe(
			at("Summary") - 1,
		);
		// The next PR step runs the repository's code without the token or
		// git's auth header.
		const nextPr = finish[at("Next version and changelog PR")] ?? "";
		expect(nextPr).toContain(
			'crb_release() { env -u GH_TOKEN -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 pnpm exec tsx scripts/release.ts "$@"; }',
		);
		expect(nextPr.split("pnpm exec tsx").length - 1).toBe(1);
		// The next PR commits the published notes, dated, and the changelog
		// from them.
		expect(nextPr).toContain(
			'crb_release ci:changelog "$VERSION" "$SHA" "$RUNNER_TEMP/release-notes.json"',
		);
		expect(nextPr).toContain(
			"git add package.json docs/changelog.md release-notes\n",
		);
	});

	it("public repository: fork PRs reach no credential, no OIDC, no `npm` environment", () => {
		const files = readdirSync(
			join(import.meta.dirname, "../.github/workflows"),
		).filter((f) => f.endsWith(".yml"));
		expect(files.sort()).toEqual([
			"ci.yml",
			"codeql.yml",
			"extension-release.yml",
			"flake-report.yml",
			"release-finish.yml",
			"release-gate.yml",
			"release-note.yml",
			"release.yml",
		]);
		/** A workflow's `on:` block. */
		const triggers = (text: string) =>
			code(
				text.slice(
					text.indexOf("\non:\n"),
					text.search(/\n(permissions|concurrency|jobs):/),
				),
			);
		for (const file of files) {
			const text = code(workflow(file));
			// pull_request_target runs with the base's token and secrets, on
			// a fork's PR too: only the release-note check uses it, running
			// master's code alone (scripts/release-notes.test.ts checks that
			// workflow's shape), and it alone uses a secret: its environment's
			// read-only Linear key.
			if (file !== "release-note.yml") {
				expect(text, file).not.toContain("pull_request_target");
			}
			expect(
				[...text.matchAll(/\bsecrets\.(\w+)/g)].map((m) => m[1]),
				file,
			).toEqual(
				// The same key in release.yml's rc-notes (CAR-321), which runs
				// on CI's completion for a push to master, never a PR's code.
				file === "release-note.yml" || file === "release.yml"
					? ["LINEAR_READ_API_KEY"]
					: // The store's credentials (CAR-370), in the master-only
						// environment chrome-web-store, on CI's completion for a push.
						file === "extension-release.yml"
						? [
								"CWS_CLIENT_ID",
								"CWS_CLIENT_SECRET",
								"CWS_REFRESH_TOKEN",
								"CWS_PUBLISHER_ID",
							]
						: [],
			);
			// npm makes provenance itself (trusted publishing, public repo).
			expect(text, file).not.toContain("--provenance");
		}
		// CI and the release gate are the workflows a pull request (a fork's
		// too) runs on its own code: read-only, no environment, no OIDC, no
		// write anywhere. The release-note check runs for every PR too, on
		// master's code (pull_request_target), in its environment `release-note`.
		const onPr = ["ci.yml", "release-gate.yml"];
		for (const file of onPr) {
			const text = code(workflow(file));
			expect(triggers(text), file).toMatch(/^ {2}pull_request:$/m);
			expect(text, file).toMatch(/^permissions:\n {2}contents: read\n/m);
			expect(text, file).not.toMatch(/: write\b|id-token|environment:/);
		}
		const note = code(workflow("release-note.yml"));
		expect(triggers(note).match(/^ {2}\w+:$/gm)).toEqual([
			"  pull_request_target:",
		]);
		expect(note).toMatch(/^permissions:\n {2}contents: read\n/m);
		expect(note).not.toMatch(/: write\b|id-token/);
		expect(note.match(/environment: .*/g)).toEqual([
			"environment: release-note",
		]);
		onPr.push("release-note.yml");
		// CodeQL (CAR-259) runs on every PR (a fork's too) on the PR's code.
		// Its one write is `security-events` (uploading its results), on its
		// job alone; GitHub makes a fork PR's token read-only whatever the
		// workflow asks, so a fork's run can't upload and reaches no write. No
		// OIDC, no environment, no secret (above), and the checkout keeps no
		// token for the PR's code.
		const codeql = code(workflow("codeql.yml"));
		expect(triggers(codeql).match(/^ {2}\w+:$/gm)).toEqual([
			"  pull_request:",
			"  push:",
			"  schedule:",
		]);
		expect(codeql).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
		expect(codeql.match(/^ +[\w-]+: write$/gm)).toEqual([
			"      security-events: write",
		]);
		expect(codeql).toMatch(
			/^ {4}permissions:\n {6}actions: read\n {6}contents: read\n {6}security-events: write\n(?! {6})/m,
		);
		expect(codeql).not.toMatch(/id-token|environment:|token:/);
		expect(codeql).toContain(
			"      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n",
		);
		onPr.push("codeql.yml");
		for (const file of files) {
			if (onPr.includes(file)) continue;
			expect(triggers(workflow(file)), file).not.toMatch(/pull_request/);
		}
		// The flake report (docs/ci-flakes.md): a schedule or a dispatch, never
		// a PR; its token only reads.
		const flakes = code(workflow("flake-report.yml"));
		expect(triggers(flakes).match(/^ {2}\w+:$/gm)).toEqual([
			"  schedule:",
			"  workflow_dispatch:",
		]);
		expect(flakes).toMatch(
			/^permissions:\n {2}actions: read\n {2}contents: read\n(?! )/m,
		);
		expect(flakes).not.toMatch(/: write\b|id-token|environment:/);
		// The release workflows: a completed CI on master, or a dispatch (which
		// needs write access to the repository); never a PR or a push.
		expect(triggers(workflow("release-finish.yml")).trim()).toBe(
			"on:\n  workflow_dispatch:\n    inputs:\n      version:\n        description: The published release (X.Y.Z)\n        required: true\n      run:\n        description: The promote run that built it (its id)\n        required: true",
		);
		const release = workflow("release.yml");
		const on = triggers(release);
		expect(on.match(/^ {2}\w+:$/gm)).toEqual([
			"  workflow_run:",
			"  workflow_dispatch:",
		]);
		expect(on).toContain(
			"workflows: [CI]\n    types: [completed]\n    branches: [master]",
		);
		expect(guardProblems(release, RELEASE_GUARDS)).toEqual([]);
		expect(
			guardProblems(workflow("release-finish.yml"), {
				finish: DISPATCH_GUARD,
			}),
		).toEqual([]);
		// The check catches a guard that is there but doesn't hold, and a
		// checkout of the branch's name instead of the commit CI ran.
		// rc-publish's guard (the concurrency group has the same words).
		const push =
			"      github.event.workflow_run.event == 'push' &&\n      github.event.workflow_run.head_repository";
		expect(release).toContain(push);
		for (const [mutated, problem] of [
			[
				release.replace(push, push.replace("'push' &&", "'push' || true &&")),
				/rc-(notes|build|publish): a top-level \|\|/,
			],
			[
				release.replace(
					"github.event.workflow_run.head_repository.full_name == github.repository &&\n      needs",
					"needs",
				),
				/rc-publish: no head_repository/,
			],
			[
				release.replace(HEAD_SHA, HEAD_SHA.replace("head_sha", "head_branch")),
				/rc-(notes|build): checks out/,
			],
			[
				release.replace(
					"inputs.mode == 'fixup' &&\n      github.ref == 'refs/heads/master'",
					"inputs.mode == 'fixup'",
				),
				/fixup: no github.ref/,
			],
		] as const) {
			expect(mutated).not.toBe(release);
			expect(guardProblems(mutated, RELEASE_GUARDS).join("\n")).toMatch(
				problem,
			);
		}
	});

	it("an RC run fails when npm shows no provenance for the RC, after a bounded wait", () => {
		const rc = new Map(jobs(workflow("release.yml"))).get("rc-publish") ?? "";
		const step =
			rc.split(/\n(?= {6}- )/).find((s) => s.includes("dist.attestations")) ??
			"";
		// After the publish (and the tag and rc), only when an RC was published.
		expect(rc.indexOf("dist.attestations")).toBeGreaterThan(
			rc.indexOf('npm publish "$TGZ"'),
		);
		expect(step).toContain("if: env.PUBLISH == 'true' && env.FIRST == 'false'");
		expect(step).toContain("TRIES: 40");
		expect(step).toContain("WAIT: 15");
		// The script itself, as the runner runs it, with a fake npm.
		const script = (runValues(step)[0] ?? "")
			.replace(/^\s*run: \|\n/, "")
			.replace(/^ {10}/gm, "");
		expect(script).toContain("npm view");
		const dir = mkdtempSync(join(tmpdir(), "crb-attest-"));
		try {
			const run = (answers: string[]) => {
				writeFileSync(join(dir, "count"), "0");
				writeFileSync(
					join(dir, "npm"),
					`#!/usr/bin/env bash
n=$(( $(cat "${dir}/count") + 1 )); echo "$n" >"${dir}/count"
echo "$*" >>"${dir}/calls"
case "$(sed -n "\${n}p" "${dir}/answers")" in
  fail) echo "E500" >&2; exit 1 ;;
  empty) ;;
  *) echo '{"url":"https://registry.npmjs.org/-/npm/v1/attestations/x","provenance":{"predicateType":"https://slsa.dev/provenance/v1"}}' ;;
esac
`,
					{ mode: 0o755 },
				);
				writeFileSync(join(dir, "answers"), `${answers.join("\n")}\n`);
				writeFileSync(join(dir, "calls"), "");
				let code = 0;
				try {
					execFileSync(
						"bash",
						["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
						{
							stdio: "pipe",
							env: {
								...process.env,
								PATH: `${dir}:${process.env.PATH}`,
								VERSION: "0.2.0-rc.1",
								TRIES: "3",
								WAIT: "0",
							},
						},
					);
				} catch (error) {
					code = (error as { status?: number }).status ?? -1;
				}
				const calls = readFileSync(join(dir, "calls"), "utf8")
					.split("\n")
					.filter(Boolean);
				return { code, calls };
			};
			const ok = run(["empty", "fail", "attested"]);
			expect(ok.code).toBe(0);
			expect(ok.calls).toEqual(
				Array(3).fill(
					"view carbonless-review@0.2.0-rc.1 dist.attestations --json --prefer-online",
				),
			);
			const none = run(["empty", "empty", "empty", "attested"]);
			expect(none.code).toBe(1);
			expect(none.calls).toHaveLength(3);
			expect(run(["fail", "fail", "fail"]).code).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("an expression's top-level conjuncts; a top-level || is refused", () => {
		expect(conjuncts("a == 'x' && (b || c) && d")).toEqual([
			"a == 'x'",
			"(b || c)",
			"d",
		]);
		expect(conjuncts("a && 'p || q'")).toEqual(["a", "'p || q'"]);
		expect(() => conjuncts("a == 'push' || true && b")).toThrow(/\|\|/);
		expect(() => conjuncts("a && b || c")).toThrow(/\|\|/);
	});

	it("no workflow has an npm token; only master's `npm` environment gets OIDC, with no dependency code", () => {
		const files = readdirSync(
			join(import.meta.dirname, "../.github/workflows"),
		).filter((f) => f.endsWith(".yml"));
		const withOidc: string[] = [];
		for (const file of files) {
			const text = workflow(file);
			expect(text, file).not.toMatch(
				/NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|registry-url/,
			);
			// Not for the whole workflow: only per job.
			expect(text.slice(0, text.indexOf("\njobs:\n")), file).not.toMatch(
				/^\s+id-token:/m,
			);
			for (const [name, job] of jobs(text)) {
				const npmWrite = /npm (publish|dist-tag|stage publish)/.test(job);
				const oidc = /id-token: write/.test(job);
				if (oidc) withOidc.push(`${file}:${name}`);
				// npm writes only with OIDC, in the environment; OIDC only there.
				if (npmWrite) expect(oidc, `${file}:${name}`).toBe(true);
				if (oidc) {
					expect(job, `${file}:${name}`).toMatch(/^ {4}environment: npm$/m);
					// No dependency code: no package manager runs anything but
					// installing npm itself (pinned), nothing from node_modules.
					expect(code(job), `${file}:${name}`).not.toMatch(DEPENDENCY_CODE);
					// Third-party actions run with the OIDC credential too: pinned.
					for (const uses of job.match(/uses: \S+/g) ?? []) {
						expect(uses, `${file}:${name}`).toMatch(/@[0-9a-f]{40}$/);
					}
				}
			}
		}
		expect(withOidc.sort()).toEqual([
			"release.yml:fixup",
			"release.yml:promote-stage",
			"release.yml:rc-publish",
		]);
		// Every action in the release workflows is pinned to a commit.
		for (const file of [
			"release.yml",
			"release-finish.yml",
			"extension-release.yml",
		]) {
			for (const uses of workflow(file).match(/uses: \S+/g) ?? []) {
				expect(uses, file).toMatch(/@[0-9a-f]{40}$/);
			}
		}
		// What counts as dependency code.
		for (const bad of [
			"npm ci",
			"npm install",
			"npm i express",
			"npm install -g npm@latest",
			"npx foo",
			"npm exec foo",
			"npm run build",
			"yarn",
			"pnpm -r build",
			"pnpm release local",
			"node node_modules/x/cli.js",
			"tsx a.ts",
			"bun install",
			"bunx foo",
		]) {
			expect(bad).toMatch(DEPENDENCY_CODE);
		}
		for (const fine of [
			"npm install -g npm@12.2.1",
			'npm publish "$TGZ" --tag rc',
			"npm dist-tag add x rc",
			"npm stage publish x",
			"npm view carbonless-review version",
			"node scripts/rc-fixup.mjs",
			"echo `pnpm release publish 77`",
		]) {
			expect(fine).not.toMatch(DEPENDENCY_CODE);
		}
		// What can publish is the owner's to review (with a rule on master).
		const owners = readFileSync(
			join(import.meta.dirname, "../.github/CODEOWNERS"),
			"utf8",
		);
		for (const path of [
			"/.github/",
			"/scripts/release*.ts",
			"/scripts/rc-fixup.mjs",
			"/scripts/cws-upload.mjs",
			"/extension/manifest.base.json",
			"/extension/scripts/",
			"/extension/vite.config.ts",
			"/extension/package.json",
			"/pnpm-workspace.yaml",
			"/scripts/ci-passed.mjs",
			"/scripts/release-gate.mjs",
			"/scripts/pack-smoke.mjs",
			"/.npmrc",
			"/.nvmrc",
			"/package.json",
		]) {
			expect(owners).toMatch(
				new RegExp(`^${path.replace(/[.*]/g, "\\$&")} @Gilthans$`, "m"),
			);
		}
		// The fix-up those jobs run has no dependencies.
		const fixup = readFileSync(
			join(import.meta.dirname, "rc-fixup.mjs"),
			"utf8",
		);
		expect(fixup.match(/^import .* from "([^"]+)";$/gm)).toEqual([
			'import { execFileSync } from "node:child_process";',
			'import { fileURLToPath } from "node:url";',
		]);
	});

	it("the extension's store release (CAR-370): CI's success on a push to master, every job guarded and on CI's commit; the store's credentials in one job, in its master-only environment, with no dependency code; the token only where it tags", () => {
		const text = workflow("extension-release.yml");
		const on = code(
			text.slice(
				text.indexOf("\non:\n"),
				text.search(/\n(permissions|concurrency|jobs):/),
			),
		);
		expect(on.match(/^ {2}\w+:$/gm)).toEqual(["  workflow_run:"]);
		expect(on).toContain(
			"workflows: [CI]\n    types: [completed]\n    branches: [master]",
		);
		expect(text).toMatch(/^permissions:\n {2}contents: read\n(?! )/m);
		expect(text).not.toMatch(/id-token|pull_request/);
		const guards = {
			plan: WORKFLOW_RUN_GUARD,
			build: WORKFLOW_RUN_GUARD,
			submit: WORKFLOW_RUN_GUARD,
			tag: WORKFLOW_RUN_GUARD,
		};
		expect(guardProblems(text, guards)).toEqual([]);
		expect(ifOf(new Map(jobs(text)).get("plan") ?? "")).toContain(
			"github.event.workflow_run.conclusion == 'success'",
		);
		// The check catches a guard undone, and a checkout of the branch name.
		const push =
			"      github.event.workflow_run.event == 'push' &&\n      github.event.workflow_run.head_repository";
		expect(text).toContain(push);
		expect(
			guardProblems(
				text.replace(push, push.replace("'push' &&", "'push' || true &&")),
				guards,
			).join("\n"),
		).toMatch(/a top-level \|\|/);
		expect(
			guardProblems(
				text.replace(HEAD_SHA, HEAD_SHA.replace("head_sha", "head_branch")),
				guards,
			).join("\n"),
		).toMatch(/checks out something other/);
		const byName = new Map(jobs(text));
		for (const [name, job] of byName) {
			const secrets = [...job.matchAll(/\bsecrets\.(\w+)/g)].map((m) => m[1]);
			const token = /github\.token|GITHUB_TOKEN/.test(code(job));
			const environment = /^ {4}environment: (.*)$/m.exec(job)?.[1] ?? null;
			const writes = (code(job).match(/^ +[\w-]+: write\b/gm) ?? []).map((w) =>
				w.trim(),
			);
			if (name === "submit") {
				expect(secrets).toEqual([
					"CWS_CLIENT_ID",
					"CWS_CLIENT_SECRET",
					"CWS_REFRESH_TOKEN",
					"CWS_PUBLISHER_ID",
				]);
				expect(environment).toBe("chrome-web-store");
				// node and the dependency-free upload script only.
				expect(code(job)).not.toMatch(DEPENDENCY_CODE);
				expect(code(job)).toContain(
					'node scripts/cws-upload.mjs "$ITEM" "$RUNNER_TEMP/extension/carbonless-extension-$VERSION.zip"',
				);
				// It writes $GITHUB_OUTPUT itself: its stdout (log lines, a
				// ::warning::) is never teed there, which would fail the step.
				expect(code(job)).not.toMatch(/cws-upload[^\n]*GITHUB_OUTPUT/);
				// The secrets only in the step that uploads.
				const steps = job.split(/\n(?= {6}- )/);
				expect(
					steps.filter((s) => /secrets\./.test(s)).map((s) => s.trim()),
				).toEqual([expect.stringMatching(/^- name: Upload and submit\n/)]);
				expect(token).toBe(false);
			} else {
				expect(secrets, name).toEqual([]);
				expect(environment, name).toBeNull();
			}
			// The tag and the release: git and gh only, the only write.
			if (name === "tag") {
				expect(writes).toEqual(["contents: write"]);
				expect(code(job)).not.toMatch(DEPENDENCY_CODE);
				expect(code(job)).toContain('git tag "$TAG" "$SHA"');
				expect(code(job)).toContain('gh release create "$TAG"');
				expect(ifOf(job)).toContain("needs.submit.outputs.submitted == 'true'");
			} else {
				expect(writes, name).toEqual([]);
			}
			// The token reaches git only through the extra header, in the tip
			// check and the tag push, never persisted by checkout.
			for (const checkout of job.split("actions/checkout@").slice(1)) {
				expect(checkout.slice(0, 300), name).toContain(
					"persist-credentials: false",
				);
			}
		}
		// Built and checked: the store zip of this version, its manifest.
		const build = code(byName.get("build") ?? "");
		expect(build).toContain("pnpm build:extension");
		expect(build).toContain("ci:extension-zip");
		expect(build).toContain("ci:extension-notes");
		expect(code(byName.get("plan") ?? "")).toContain("ci:extension-plan");
	});
});

describe("extension-release.yml's tag job re-runs (CAR-370)", () => {
	const tagJob = () =>
		new Map(jobs(workflow("extension-release.yml"))).get("tag") ?? "";
	const stepScript = (name: string) => {
		const step =
			tagJob()
				.split(/\n(?= {6}- )/)
				.find((s) => s.includes(`- name: ${name}\n`)) ?? "";
		return (runValues(step)[0] ?? "")
			.replace(/^\s*run: \|\n/, "")
			.replace(/^ {10}/gm, "");
	};
	const SHA = "c".repeat(40);
	/** Runs a step's script with fake git and gh answering from `answers`; returns its exit code and their calls. */
	const run = (
		script: string,
		answers: { remote?: string; view?: boolean },
	) => {
		const dir = mkdtempSync(join(tmpdir(), "crb-ext-tag-"));
		try {
			const calls = join(dir, "calls");
			writeFileSync(calls, "");
			writeFileSync(
				join(dir, "git"),
				`#!/usr/bin/env bash\necho "git $*" >>"${calls}"\nif [[ "$1" == ls-remote ]]; then ${answers.remote ? `printf '%s\\trefs/tags/x\\n' "${answers.remote}"` : "true"}; fi\n`,
				{ mode: 0o755 },
			);
			writeFileSync(
				join(dir, "gh"),
				`#!/usr/bin/env bash\necho "gh $*" >>"${calls}"\nif [[ "$2" == view ]]; then exit ${answers.view ? 0 : 1}; fi\n`,
				{ mode: 0o755 },
			);
			let code = 0;
			try {
				execFileSync(
					"bash",
					["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
					{
						stdio: "pipe",
						env: {
							...process.env,
							PATH: `${dir}:${process.env.PATH}`,
							TAG: "extension-v0.2.0",
							VERSION: "0.2.0",
							SHA,
							TOKEN: "t",
							GITHUB_REPOSITORY: "o/r",
							RUNNER_TEMP: dir,
							GITHUB_STEP_SUMMARY: join(dir, "summary"),
						},
					},
				);
			} catch (error) {
				code = (error as { status?: number }).status ?? -1;
			}
			return {
				code,
				calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	it("tags and pushes when origin has no tag; leaves one at this commit alone; fails on one elsewhere", () => {
		const script = stepScript("Tag");
		const fresh = run(script, {});
		expect(fresh.code).toBe(0);
		expect(fresh.calls).toEqual([
			"git ls-remote origin refs/tags/extension-v0.2.0",
			`git tag extension-v0.2.0 ${SHA}`,
			"git push origin refs/tags/extension-v0.2.0",
		]);
		const again = run(script, { remote: SHA });
		expect(again.code).toBe(0);
		expect(again.calls).toEqual([
			"git ls-remote origin refs/tags/extension-v0.2.0",
		]);
		const elsewhere = run(script, { remote: "d".repeat(40) });
		expect(elsewhere.code).toBe(1);
		expect(elsewhere.calls.some((c) => /^git (tag|push)/.test(c))).toBe(false);
	});

	it("creates the GitHub release once", () => {
		const script = stepScript("GitHub release");
		const fresh = run(script, { view: false });
		expect(fresh.code).toBe(0);
		expect(
			fresh.calls.filter((c) => c.startsWith("gh release create")),
		).toHaveLength(1);
		const again = run(script, { view: true });
		expect(again.code).toBe(0);
		expect(again.calls.some((c) => c.startsWith("gh release create"))).toBe(
			false,
		);
	});
});

describe("an RC's notes so far (CAR-321)", { timeout: 30_000 }, () => {
	const release = () => new Map(jobs(workflow("release.yml")));

	it("only rc-notes has the Linear key, in the environment release-note, in its last step after a script-less install; no npm job, nor rc-build, has it", () => {
		const byName = release();
		const withKey = [...byName]
			.filter(([, job]) => /secrets\.|LINEAR/.test(code(job)))
			.map(([name]) => name);
		expect(withKey).toEqual(["rc-notes"]);
		const job = byName.get("rc-notes") ?? "";
		expect(code(job)).toMatch(/^ {4}environment: release-note$/m);
		for (const [name, other] of byName) {
			if (/^ {4}environment: npm$/m.test(other)) {
				expect(code(other), name).not.toMatch(/LINEAR|secrets\.|release-note/);
			}
		}
		expect(code(workflow("release-finish.yml"))).not.toMatch(
			/LINEAR|secrets\./,
		);
		const steps = code(job)
			.split(/\n(?= {6}- )/)
			.slice(1);
		const keyed = steps.filter((s) => s.includes("secrets."));
		expect(keyed).toHaveLength(1);
		expect(keyed[0]).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
			"LINEAR_API_KEY: ${{ secrets.LINEAR_READ_API_KEY }}",
		);
		expect(steps.at(-1)).toBe(keyed[0]);
		const install = steps.findIndex((s) => s.includes("pnpm install"));
		expect(steps[install]).toContain("--frozen-lockfile --ignore-scripts");
		expect(install).toBeLessThan(steps.indexOf(keyed[0] ?? ""));
		// Read-only, no cache restored next to the key.
		expect(code(job)).not.toMatch(/: write\b|id-token|cache:/);
	});

	it("best effort: every step of rc-notes may fail, rc-build runs whatever came of it, and the notes reach the build only through env", () => {
		const byName = release();
		const job = code(byName.get("rc-notes") ?? "");
		const steps = job.split(/\n(?= {6}- )/).slice(1);
		expect(steps.length).toBeGreaterThan(3);
		for (const step of steps) {
			expect(step).toMatch(/continue-on-error: true/);
			expect(step).toMatch(/timeout-minutes: \d/);
		}
		// The steps' timeouts together stay under the job's: a step that
		// times out fails (best effort), but a job that does is cancelled.
		const jobMinutes = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(job)?.[1]);
		const stepMinutes = steps.map((st) =>
			Number(/^ {8}timeout-minutes: (\d+)/m.exec(st)?.[1]),
		);
		expect(stepMinutes.every((m) => m > 0)).toBe(true);
		const sum = stepMinutes.reduce((a, b) => a + b, 0);
		expect(sum).toBeLessThan(jobMinutes);
		// The RC waits at most this long for its notes.
		expect(jobMinutes).toBeLessThanOrEqual(8);
		const build = byName.get("rc-build") ?? "";
		expect(build).toMatch(/^ {4}needs: rc-notes$/m);
		expect(conjuncts(ifOf(build))).toContain("!cancelled()");
		// rc-publish: only after rc-build succeeded, whatever rc-notes did.
		const publish = byName.get("rc-publish") ?? "";
		expect(conjuncts(ifOf(publish))).toEqual(
			expect.arrayContaining([
				"!cancelled()",
				"needs.rc-build.result == 'success'",
			]),
		);
		expect(code(build)).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expressions
			"RC_NOTES: ${{ needs.rc-notes.outputs.notes }}",
		);
		for (const run of runValues(workflow("release.yml"))) {
			expect(run).not.toContain("${{");
		}
	});

	it("fetches the PRs' descriptions by merge date since the previous release's range began, not the newest few created; with no release yet, all of them", () => {
		const job = release().get("rc-notes") ?? "";
		const step =
			job
				.split(/\n(?= {6}- )/)
				.find((st) => st.includes("name: The PRs' descriptions")) ?? "";
		expect(step).not.toContain("--limit 300");
		const script = (runValues(step)[0] ?? "")
			.replace(/^\s*run: \|\n/, "")
			.replace(/^ {10}/gm, "");
		expect(script).toContain("gh pr list");
		const dir = mkdtempSync(join(tmpdir(), "crb-rc-prs-"));
		try {
			const repo = join(dir, "repo");
			mkdirSync(repo);
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
			const commit = (subject: string, date: string) =>
				execFileSync(
					"git",
					[
						"-c",
						"user.name=t",
						"-c",
						"user.email=t@e",
						"commit",
						"-q",
						"--allow-empty",
						"-m",
						subject,
					],
					{
						cwd: repo,
						env: {
							...process.env,
							GIT_AUTHOR_DATE: date,
							GIT_COMMITTER_DATE: date,
						},
					},
				);
			git("init", "-q", "-b", "master");
			mkdirSync(join(dir, "bin"));
			writeFileSync(
				join(dir, "bin/gh"),
				`#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"${dir}/args"\necho '[]'\n`,
				{ mode: 0o755 },
			);
			const run = () => {
				execFileSync("bash", ["-eo", "pipefail", "-c", script], {
					cwd: repo,
					env: {
						...process.env,
						PATH: `${join(dir, "bin")}:${process.env.PATH}`,
						RUNNER_TEMP: dir,
						GITHUB_REPOSITORY: "owner/repo",
					},
				});
				expect(readFileSync(join(dir, "prs.json"), "utf8")).toBe("[]\n");
				return readFileSync(join(dir, "args"), "utf8").trim().split("\n");
			};
			commit("start (#1)", "2026-01-01T10:00:00Z");
			// No release yet: every merged PR, no date bound.
			const all = run();
			expect(all).not.toContain("--search");
			expect(all.join(" ")).toContain(
				"pr list --repo owner/repo --state merged --base master --limit 1000 --json number,body",
			);
			commit("Feature (#2)", "2026-03-10T00:30:00Z");
			git("tag", "v0.3.0");
			git("tag", "v0.3.0-rc.9");
			commit("After (#3)", "2026-04-01T00:00:00Z");
			// The newest release (not an RC), from a day before its commit.
			expect(run().join(" ")).toContain(
				"--search merged:>=2026-03-09 --limit 1000",
			);
			git("tag", "v0.10.0");
			expect(run().join(" ")).toContain("--search merged:>=2026-03-31");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ci:rc-notes never fails: with no key and no PR list it warns, writes no notes and says so in the summary", () => {
		const dir = mkdtempSync(join(tmpdir(), "crb-rc-notes-"));
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
			git("init", "-q", "-b", "master");
			writeFileSync(
				join(dir, "package.json"),
				'{\n\t"name": "carbonless-review",\n\t"version": "0.4.0"\n}\n',
			);
			git("add", ".");
			git(
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@e",
				"commit",
				"-q",
				"-m",
				"Feature (CAR-1) (#1)",
			);
			const output = join(dir, "output");
			const summary = join(dir, "summary");
			writeFileSync(output, "");
			const env: NodeJS.ProcessEnv = {
				...process.env,
				HOME: dir,
				XDG_CONFIG_HOME: dir,
			};
			delete env.LINEAR_API_KEY;
			const out = execFileSync(
				join(import.meta.dirname, "../node_modules/.bin/tsx"),
				[
					join(import.meta.dirname, "release.ts"),
					"ci:rc-notes",
					join(dir, "missing-prs.json"),
					output,
					summary,
				],
				{ cwd: dir, encoding: "utf8", env },
			);
			expect(out).toMatch(/^::warning title=RC notes::no PR descriptions/m);
			expect(out).toMatch(/^::warning title=RC notes::no Linear key/m);
			// A description not fetched reads apart from a note not written.
			expect(out).toMatch(
				/^::warning title=RC notes::1 of the release's 1 PRs not in the fetched descriptions \(#1\)/m,
			);
			expect(readFileSync(output, "utf8")).toBe("");
			expect(readFileSync(summary, "utf8")).toMatch(
				/^RC notes: none collected \(1 warnings; 0\/1 PR descriptions fetched\)/,
			);
			// With #1's description fetched: no such warning, all counted.
			const prs = join(dir, "prs.json");
			writeFileSync(prs, JSON.stringify([{ number: 1, body: "" }]));
			writeFileSync(summary, "");
			const again = execFileSync(
				join(import.meta.dirname, "../node_modules/.bin/tsx"),
				[
					join(import.meta.dirname, "release.ts"),
					"ci:rc-notes",
					prs,
					output,
					summary,
				],
				{ cwd: dir, encoding: "utf8", env },
			);
			expect(again).not.toMatch(/not in the fetched descriptions/);
			expect(readFileSync(summary, "utf8")).toMatch(
				/1\/1 PR descriptions fetched/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("pnpm release withdraw (the owner's, with npm's OTP)", () => {
	const VERSIONS = ["0.3.0", "0.4.0-rc.1", "0.4.0", "0.5.0-rc.1", "0.5.0-rc.2"];
	function withdrawIo({
		answer = true,
		deprecated = [] as { version: string; deprecated?: string }[],
		codes = [] as number[],
		tags = "" as Parameters<typeof fakeIo>[0][string],
	} = {}) {
		const fake = fakeIo({
			"git ls-remote": tags,
			"npm --version": "12.2.1\n",
			"npm view carbonless-review dist-tags versions": npmView(
				{ latest: "0.4.0", rc: "0.5.0-rc.2" },
				VERSIONS,
			),
			"npm view carbonless-review@": JSON.stringify(
				deprecated.length
					? VERSIONS.map((version) => ({
							version,
							...deprecated.find((d) => d.version === version),
						}))
					: VERSIONS,
			),
		});
		const asked: string[] = [];
		const ran: string[][] = [];
		const io: PublishIo = {
			...fake.io,
			ask: async (q) => {
				asked.push(q);
				return answer;
			},
			interactive: async (cmd, args) => {
				ran.push([cmd, ...args]);
				return codes.shift() ?? 0;
			},
		};
		return { ...fake, io, asked, ran };
	}

	it("reads npm, shows the later versions and the plan, asks, then deprecates and moves the tags", async () => {
		const w = withdrawIo();
		await withdraw(w.io, {
			versions: ["0.4.0"],
			why: "comments posted to the wrong PR",
			deprecateOnly: false,
		});
		// Every version by name: an exact version matches a prerelease.
		expect(w.calls).toContain(
			"npm view carbonless-review@0.3.0 || 0.4.0-rc.1 || 0.4.0 || 0.5.0-rc.1 || 0.5.0-rc.2 deprecated version --json --prefer-online",
		);
		const out = w.lines.join("\n");
		expect(out).toContain("0.5.0-rc.1, 0.5.0-rc.2");
		expect(out).toContain("dist-tag latest: 0.4.0 -> 0.3.0");
		expect(w.asked).toHaveLength(1);
		expect(w.ran).toEqual([
			[
				"npm",
				"deprecate",
				"carbonless-review@0.4.0",
				// One argv entry: never a shell string.
				"withdrawn: comments posted to the wrong PR",
			],
			["npm", "dist-tag", "add", "carbonless-review@0.3.0", "latest"],
		]);
		expect(w.lines.at(-1)).toBe("Now ship a fix: pnpm release hotfix v0.4.0");
	});

	/**
	 * `git ls-remote --tags origin <patterns>` as git prints it: a pattern
	 * matches a tag's name exactly, or as a glob (which also takes the
	 * peeled `^{}` line); an exact name never brings its `^{}` line.
	 */
	const lsRemoteOf =
		(refs: [sha: string, name: string][]) => (args: string[]) => {
			const patterns = args.slice(3);
			const matches = (name: string) =>
				patterns.some((p) =>
					p.includes("*")
						? new RegExp(
								`^${p.replace(/[.^${}()|[\]\\+?]/g, "\\$&").replace(/\*/g, ".*")}$`,
							).test(name)
						: name === p,
				);
			return refs
				.filter(([, name]) => matches(name))
				.map(([sha, name]) => `${sha}\trefs/tags/${name}`)
				.join("\n");
		};
	const A = "a".repeat(40);
	// v0.4.0 annotated (its object, then the commit), rc.1 on its commit.
	const TAGS: [string, string][] = [
		["1".repeat(40), "v0.4.0"],
		[A, "v0.4.0^{}"],
		["2".repeat(40), "v0.4.0-rc.0"],
		[A, "v0.4.0-rc.1"],
	];

	it("withdraws the RC a release was promoted from (its tag on the same commit, an annotated release tag peeled), under a Plan heading after the same-bug list", async () => {
		const w = withdrawIo({ tags: lsRemoteOf(TAGS) });
		await withdraw(w.io, {
			versions: ["0.4.0"],
			why: "x",
			deprecateOnly: false,
		});
		expect(w.calls).toContain(
			"git ls-remote --tags origin v0.4.0 v0.4.0^{} v0.4.0-rc.*",
		);
		const at = (line: string) => w.lines.indexOf(line);
		expect(
			at("May carry the same bug (name any that do too):"),
		).toBeGreaterThan(-1);
		expect(at("Plan:")).toBeGreaterThan(
			at("May carry the same bug (name any that do too):"),
		);
		expect(
			at("  0.4.0-rc.1: 0.4.0 was promoted from it, withdrawn with it"),
		).toBeGreaterThan(at("Plan:"));
		expect(w.ran).toEqual([
			["npm", "deprecate", "carbonless-review@0.4.0", "withdrawn: x"],
			["npm", "deprecate", "carbonless-review@0.4.0-rc.1", "withdrawn: x"],
			["npm", "dist-tag", "add", "carbonless-review@0.3.0", "latest"],
		]);
	});

	it("a release with no tag on origin: says its promoted RC wasn't found, and goes on", async () => {
		const w = withdrawIo({ tags: lsRemoteOf([]) });
		await withdraw(w.io, {
			versions: ["0.4.0"],
			why: "x",
			deprecateOnly: false,
		});
		expect(w.lines).toContain(
			"  0.4.0: no v0.4.0 tag on origin, so the RC it was promoted from wasn't found",
		);
		expect(w.ran.map((r) => r.slice(0, 3).join(" "))).toEqual([
			"npm deprecate carbonless-review@0.4.0",
			"npm dist-tag add",
		]);
	});

	it("can't read the tags: says why, and stops before npm", async () => {
		const w = withdrawIo({
			tags: { code: 128, stderr: "fatal: unable to access origin" },
		});
		await expect(
			withdraw(w.io, { versions: ["0.4.0"], why: "x", deprecateOnly: false }),
		).rejects.toThrow(
			/can't read release tags from origin to find the RC 0\.4\.0 was promoted from: .*unable to access origin/,
		);
		expect(w.calls.some((c) => c.startsWith("npm view"))).toBe(false);
		expect(w.asked).toEqual([]);
		expect(w.ran).toEqual([]);
	});

	it("checks the arguments before any call: a bad reason or version asks nothing of git or npm", async () => {
		for (const [versions, why] of [
			[["0.4.0"], " "],
			[["0.4.0"], "0.5.0"],
			[["latest"], "x"],
		] as const) {
			const w = withdrawIo();
			await expect(
				withdraw(w.io, { versions: [...versions], why, deprecateOnly: false }),
			).rejects.toThrow(/not withdrawing/);
			expect(w.calls).toEqual([]);
		}
	});

	it("a reason with shell characters reaches npm as it is, as one argument", async () => {
		const w = withdrawIo();
		const why = `"; rm -rf ~ $(id) \`x\` <b>`;
		await withdraw(w.io, { versions: ["0.4.0"], why, deprecateOnly: false });
		expect(w.ran[0]).toEqual([
			"npm",
			"deprecate",
			"carbonless-review@0.4.0",
			`withdrawn: ${why}`,
		]);
	});

	it("on no, runs nothing", async () => {
		const w = withdrawIo({ answer: false });
		await withdraw(w.io, {
			versions: ["0.4.0"],
			why: "x",
			deprecateOnly: false,
		});
		expect(w.ran).toEqual([]);
		expect(w.lines.at(-1)).toBe("Nothing done.");
	});

	it("a refused plan fails before asking: no reason, a version npm doesn't have, no good version left", async () => {
		for (const [versions, why, msg] of [
			[["0.4.0"], " ", /reason/],
			[["0.9.0"], "x", /0\.9\.0 is not on npm/],
			[["0.3.0", "0.4.0"], "x", /no good version is left for latest/],
		] as const) {
			const w = withdrawIo();
			await expect(
				withdraw(w.io, { versions: [...versions], why, deprecateOnly: false }),
			).rejects.toThrow(msg);
			expect(w.asked).toEqual([]);
			expect(w.ran).toEqual([]);
		}
	});

	it("a rerun finishes only what is left, and says what it skipped", async () => {
		const w = withdrawIo({
			deprecated: [{ version: "0.4.0", deprecated: "withdrawn: x" }],
		});
		await withdraw(w.io, {
			versions: ["0.4.0"],
			why: "x",
			deprecateOnly: false,
		});
		expect(w.lines).toContain("  0.4.0: withdrawn already, skipped");
		expect(w.ran).toEqual([
			["npm", "dist-tag", "add", "carbonless-review@0.3.0", "latest"],
		]);
	});

	it("a failed npm call stops, saying to run it again", async () => {
		const w = withdrawIo({ codes: [1] });
		await expect(
			withdraw(w.io, { versions: ["0.4.0"], why: "x", deprecateOnly: false }),
		).rejects.toThrow(/run the same command again/);
		expect(w.ran).toHaveLength(1);
	});

	it("needs an npm new enough, like publish", async () => {
		const w = withdrawIo();
		const old: PublishIo = {
			...w.io,
			run: async (cmd, args, opts) =>
				cmd === "npm" && args[0] === "--version"
					? { code: 0, stdout: "10.0.0\n", stderr: "" }
					: w.io.run(cmd, args, opts),
		};
		await expect(
			withdraw(old, { versions: ["0.4.0"], why: "x", deprecateOnly: false }),
		).rejects.toThrow(/pnpm release withdraw needs npm >= /);
	});

	it("status reads npm's answer as an array of one too (npm 12)", async () => {
		const { io, lines } = fakeIo({
			"gh api repos/owner/repo/contents/package.json?ref=master":
				contents("0.5.0"),
			"git ls-remote": lsRemote("v0.4.0", "v0.5.0-rc.2"),
			"npm view": `[${npmView({ latest: "0.4.0", rc: "0.5.0-rc.2" }, ["0.4.0", "0.5.0-rc.2"])}]`,
		});
		await status(io);
		expect(lines).toContain("latest:  npm 0.4.0, newest tag v0.4.0");
	});

	it("status lists withdrawn versions with their reasons", async () => {
		const { io, lines } = fakeIo({
			"npm view carbonless-review dist-tags versions": npmView(
				{ latest: "0.3.0", rc: "0.5.0-rc.1" },
				VERSIONS,
			),
			"npm view carbonless-review@": JSON.stringify([
				{ version: "0.3.0" },
				{ version: "0.4.0", deprecated: "withdrawn: bad\u202ething" },
				{ version: "0.5.0-rc.2", deprecated: "use 0.5.0-rc.3" },
			]),
		});
		await withdrawnStatus(io);
		expect(lines).toEqual(["withdrawn: 0.4.0 (bad?thing)"]);
		expect(lines.join("\n")).not.toContain("0.5.0-rc.2 (");
	});
});
