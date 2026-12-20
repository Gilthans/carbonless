import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	prView,
	reviewThread,
	threadComment,
} from "../../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import { REVIEW_PREAMBLE } from "../../shared/agent";
import type { FileHunks, ReviewView } from "../../shared/types";
import { whitespaceLines } from "../../shared/whitespace";
import { hunkView } from "../../web/files/whitespace";
import { MAX_DIFF_CHARS, MAX_FILE_BYTES } from "../agent/reads";
import { buildApp } from "../app";
import { SessionRegistry } from "../registry";
import { ThreadPlacer } from "../rereview/threads";
import { RefStore } from "../review/refStore";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

type Tool = { error: boolean; value: Record<string, unknown> };
type Ranges = [number, number][];
type DiffFile = {
	path: string;
	oldPath?: string;
	status?: string;
	binary?: boolean;
	changes?: string[];
	diff: string;
	hunks: number;
	whitespaceOnly: { LEFT: Ranges; RIGHT: Ranges };
	pairs: [number, number][];
	nextHunk?: number;
};
type Diff = {
	comparison: {
		base: string;
		head: string;
		from: number | null;
		to: number | null;
	};
	files: DiffFile[];
	unchanged?: number;
	omitted?: string[];
};

/**
 * The agent's reads of the code (CAR-182) through crb's MCP, against a
 * real review: `diff` (full diff, since the last pass, between patch
 * sets; crb's analysis), `file`, and `review`'s patch sets and thread
 * places on the head.
 */
describe("/mcp reads: diff, file, patch sets, threads at head", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;
	let clients: Client[];

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		clients = [];
		app = await buildApp(registry, { accessKey: null, mcpKeepAliveMs: 50 });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
	});
	afterEach(async () => {
		await Promise.all(clients.map((c) => c.close().catch(() => {})));
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const connect = async (): Promise<Client> => {
		const client = new Client({ name: "test-session", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`http://${host}/mcp`)),
		);
		clients.push(client);
		return client;
	};
	const call = async (
		client: Client,
		name: string,
		args: Record<string, unknown>,
	): Promise<Tool> => {
		const r = await client.callTool({ name, arguments: args });
		const [first] = r.content as { type: string; text: string }[];
		return { error: r.isError === true, value: JSON.parse(first?.text ?? "") };
	};
	const api = (url: string, method = "GET", payload?: unknown) =>
		app.inject({
			method: method as "GET",
			url: `/api/r/${id}${url}`,
			headers: { host },
			...(payload === undefined ? {} : { payload: payload as object }),
		});
	const link = () => `http://${host}/r/${id}`;
	/** attach, Approve in the page, attach again: the session's token. */
	const join = async (client: Client): Promise<string> => {
		const asked = await call(client, "attach", {
			review: link(),
			name: "carbonless · main",
		});
		const request = asked.value.request as string;
		const ok = await api(`/agent/join/${request}`, "POST", { approve: true });
		expect(ok.statusCode, ok.body).toBe(200);
		const approved = await call(client, "attach", {
			review: link(),
			name: "carbonless · main",
			request,
		});
		expect(approved.value.state).toBe("approved");
		return approved.value.token as string;
	};
	const joined = async () => {
		const client = await connect();
		const token = await join(client);
		return {
			ok: async (name: string, args: Record<string, unknown> = {}) => {
				const r = await call(client, name, { token, ...args });
				expect(r.error, `${name}: ${JSON.stringify(r.value)}`).toBe(false);
				return r.value;
			},
			refused: async (name: string, args: Record<string, unknown>) => {
				const r = await call(client, name, { token, ...args });
				expect(r.error, `${name} ${JSON.stringify(args)}`).toBe(true);
				return r.value as { error: string; message: string };
			},
			/** A call's error flag and text, whatever its shape (schema refusals are text). */
			raw: async (name: string, args: Record<string, unknown>) => {
				const r = await client.callTool({
					name,
					arguments: { token, ...args },
				});
				const [first] = r.content as { type: string; text: string }[];
				return { error: r.isError === true, text: first?.text ?? "" };
			},
		};
	};
	const view = async (query = ""): Promise<ReviewView> => {
		const res = await api(`/review${query}`);
		expect(res.statusCode, res.body).toBe(200);
		return res.json() as ReviewView;
	};
	const mark = async (v: ReviewView, key: string) => {
		const res = await app.inject({
			method: "POST",
			url: `/api/r/${id}/review/states`,
			headers: { host },
			payload: { revision: v.revision, changes: [{ key, state: "reviewed" }] },
		});
		expect(res.statusCode, res.body).toBe(200);
	};
	/** Marks every cluster of the view reviewed: nothing left unreviewed there. */
	const markAll = async (v: ReviewView) => {
		const changes = v.files.flatMap((f) =>
			f.clusters.map((c) => ({ key: c.key, state: "reviewed" })),
		);
		const res = await app.inject({
			method: "POST",
			url: `/api/r/${id}/review/states`,
			headers: { host },
			payload: { revision: v.revision, changes },
		});
		expect(res.statusCode, res.body).toBe(200);
	};
	const keyOf = (v: ReviewView, path: string) => {
		const c = v.files.find((f) => f.path === path)?.clusters[0];
		if (!c) throw new Error(`no cluster in ${path}`);
		return c.key;
	};
	const refresh = async () => {
		const res = await api("/refresh", "POST");
		expect(res.statusCode, res.body).toBe(200);
	};
	const refs = async () => {
		const session = await registry.get(id);
		const repo = (session as unknown as { repo: string }).repo;
		return execFileSync(
			"git",
			["for-each-ref", "--format=%(refname) %(objectname)", "refs/crb"],
			{ cwd: repo, encoding: "utf8", env: testGitEnv() },
		);
	};
	/**
	 * PS1 on the PR's first head, PS2 on a second one that adds b.txt;
	 * `all`: every change reviewed in both (else one cluster of a.txt in
	 * PS1 and b.txt in PS2: the rest is left unreviewed, unchanged since PS1).
	 */
	const twoPatchsets = async (all = true) => {
		const h1 = pr.head();
		const first = await view();
		if (all) await markAll(first);
		else await mark(first, keyOf(first, "a.txt"));
		const h2 = pr.moveHead({ "b.txt": "b\n" });
		await refresh();
		const atHead = await view(`?head=${h2}`);
		if (all) await markAll(atHead);
		else await mark(atHead, keyOf(atHead, "b.txt"));
		expect((await view("?patchset=2")).patchset).toBe(2);
		return { h1, h2 };
	};

	it("the agent is told of diff and file", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name);
		expect(names).toContain("diff");
		expect(names).toContain("file");
		expect(REVIEW_PREAMBLE).toContain("`diff`");
		expect(REVIEW_PREAMBLE).toContain("`file`");
	});

	it("diff: the review's full diff from crb's clone, as unified text per file; the read writes no review marks or agent threads", async () => {
		const s = await joined();
		const stored = await refs();
		const before = await view();
		const threadsBefore = (await api("/agent/threads")).json();
		const d = (await s.ok("diff")) as unknown as Diff;
		expect(d.comparison).toEqual({
			base: pr.mergeBase,
			head: pr.head(),
			from: null,
			to: null,
			// No question held: the review's head (CAR-576).
			source: "default",
		});
		expect(d.files.map((f) => [f.path, f.status])).toEqual([
			["a.txt", "modified"],
			["new.txt", "added"],
		]);
		const a = d.files[0] as DiffFile;
		expect(a.hunks).toBe(2);
		expect(a.diff).toContain(
			"@@ -1,5 +1,5 @@\n line 1\n-line 2\n+line 2 changed",
		);
		expect(a.diff).toContain("-line 26\n+line 26 changed");
		// The page pairs each edited line with its old one.
		expect(a.pairs).toEqual([
			[2, 2],
			[26, 26],
		]);
		expect(a.whitespaceOnly).toEqual({ LEFT: [], RIGHT: [] });
		expect(d.files[1]?.diff).toBe("@@ -0,0 +1,1 @@\n+new");
		expect(d.omitted).toBeUndefined();
		// One file by path.
		const one = (await s.ok("diff", { path: "new.txt" })) as unknown as Diff;
		expect(one.files.map((f) => f.path)).toEqual(["new.txt"]);
		// No review marks, no agent threads, nothing resolved by the read.
		const after = await view();
		expect(after.progress).toEqual(before.progress);
		expect(after.files.map((f) => f.clusters.map((c) => c.state))).toEqual(
			before.files.map((f) => f.clusters.map((c) => c.state)),
		);
		expect((await api("/agent/threads")).json()).toEqual(threadsBefore);
		// No ref moved.
		expect(await refs()).toBe(stored);
	});

	it("diff: crb's analysis per file is the page's own (whitespace-only lines, paired lines)", async () => {
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[1] = "line 2 changed";
		lines[25] = "line 26 changed";
		// Re-indented only: whitespace-only.
		lines[9] = "    line 10";
		// Two lines become one edited line: paired by similarity.
		lines.splice(14, 2, "line 15 and more");
		pr.moveHead({ "a.txt": `${lines.join("\n")}\n` });
		await refresh();
		const s = await joined();
		const d = (await s.ok("diff", { path: "a.txt" })) as unknown as Diff;
		const got = d.files[0] as DiffFile;
		expect(got.whitespaceOnly).toEqual({ LEFT: [[10, 10]], RIGHT: [[10, 10]] });
		expect(got.pairs).toContainEqual([15, 15]);
		// The page's computation over the hunks it is served.
		const v = await view();
		const index = v.files.find((f) => f.path === "a.txt")?.index;
		const res = await api(`/files/${index}/hunks?revision=${v.revision}`);
		expect(res.statusCode, res.body).toBe(200);
		const { hunks } = res.json() as FileHunks;
		const pagePairs = hunks.flatMap((h) =>
			hunkView(h.lines, false).pairs.map(([del, add]) => [
				del.oldNo,
				add.newNo,
			]),
		);
		const pageWs = hunks.flatMap((h) => [...whitespaceLines(h.lines)]);
		expect(got.pairs).toEqual(pagePairs);
		expect(got.whitespaceOnly.LEFT.flat()).toEqual(
			pageWs.filter((l) => l.kind === "del").flatMap((l) => [l.oldNo, l.oldNo]),
		);
		expect(got.whitespaceOnly.RIGHT.flat()).toEqual(
			pageWs.filter((l) => l.kind === "add").flatMap((l) => [l.newNo, l.newNo]),
		);
	});

	it("review: the reviewer's patch sets, the last one and what 'since your last pass' compares from", async () => {
		const s = await joined();
		const fresh = (await s.ok("review")).review as Record<string, unknown>;
		expect(fresh).toMatchObject({
			patchsets: [],
			lastReviewed: null,
			sinceLast: null,
			headPatchset: null,
		});
		const { h1, h2 } = await twoPatchsets();
		const r = (await s.ok("review")).review as Record<string, unknown>;
		expect(r.patchsets).toEqual([
			{
				number: 1,
				head: h1,
				mergeBase: pr.mergeBase,
				startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			},
			{
				number: 2,
				head: h2,
				mergeBase: pr.mergeBase,
				startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
			},
		]);
		expect(r).toMatchObject({ lastReviewed: 2 });
		expect(r).toMatchObject({
			head: { commit: h2 },
			headPatchset: 2,
			sinceLast: 1,
		});
	});

	it("diff from 'last', and between two patch sets: the since view's changes only; the files it doesn't change are counted", async () => {
		const { h1, h2 } = await twoPatchsets();
		const s = await joined();
		const between = (await s.ok("diff", { from: 1, to: 2 })) as unknown as Diff;
		expect(between.comparison).toEqual({
			base: h1,
			head: h2,
			from: 1,
			to: 2,
		});
		// Everything reviewed in PS1: only b.txt changed since.
		expect(between.files.map((f) => f.path)).toEqual(["b.txt"]);
		expect(between.files[0]).toMatchObject({
			changed: true,
			diff: "@@ -0,0 +1,1 @@\n+b",
		});
		expect(between.unchanged).toBe(2);
		// Asked by path, an unchanged file says so.
		const same = (await s.ok("diff", {
			from: 1,
			to: 2,
			path: "a.txt",
		})) as unknown as { files: { changed?: boolean; diff: string }[] };
		expect(same.files[0]).toMatchObject({ changed: false, diff: "" });
		// PS1's own full diff hasn't b.txt.
		const ps1 = (await s.ok("diff", { to: 1 })) as unknown as Diff;
		expect(ps1.comparison).toMatchObject({ head: h1, from: null, to: 1 });
		expect(ps1.files.map((f) => f.path)).toEqual(["a.txt", "new.txt"]);
		// "last" relative to PS2: PS1.
		const last = (await s.ok("diff", {
			from: "last",
			to: 2,
		})) as unknown as Diff;
		expect(last).toEqual(between);
		// "last" with no `to`: relative to the review's head.
		const r = (await s.ok("review")).review as { headPatchset: number | null };
		// The review is on PS2, the head the reviewer marked last.
		expect(r.headPatchset).toBe(2);
		expect(await s.ok("diff", { from: "last" })).toEqual(between);
		// Not before the head: refused, never an empty diff.
		for (const args of [{ from: 2, to: 1 }, { from: 2, to: 2 }, { from: 9 }]) {
			const r = await s.refused("diff", args);
			expect(r.error, JSON.stringify(args)).toBe("invalid");
		}
		const none = await s.refused("diff", { from: "last", to: 1 });
		expect(none).toMatchObject({
			error: "invalid",
			message: expect.stringContaining("only the full diff"),
		});
	});

	it("diff past its budget names the files it left out and cuts a long one with a marker", async () => {
		const big = Array.from(
			{ length: 30_000 },
			(_, i) => `a long line of the big file, number ${i}`,
		);
		pr.moveHead({ "big.txt": `${big.join("\n")}\n` });
		await refresh();
		const s = await joined();
		const all = (await s.ok("diff")) as unknown as Diff;
		expect(all.files.map((f) => f.path)).toEqual([
			"a.txt",
			"big.txt",
			"new.txt",
		]);
		// big.txt doesn't fit: the budget is spent, and every file after it
		// is named without being read.
		expect(all.omitted).toEqual(["big.txt", "new.txt"]);
		const left = all.files.find((f) => f.path === "big.txt");
		expect(left).toMatchObject({ diff: "", hunks: 1, nextHunk: 0 });
		// Not read: marked unread, with no hunk count or analysis it hasn't.
		const unread = all.files.find((f) => f.path === "new.txt");
		expect(unread).toMatchObject({ diff: "", nextHunk: 0, unread: true });
		expect(unread).not.toHaveProperty("hunks");
		expect(unread).not.toHaveProperty("pairs");
		expect(unread).not.toHaveProperty("whitespaceOnly");
		// The file before it is whole.
		expect(all.files.find((f) => f.path === "a.txt")?.diff).toContain(
			"+line 2 changed",
		);
		const one = (await s.ok("diff", { path: "big.txt" })) as unknown as Diff;
		const text = one.files[0]?.diff ?? "";
		expect(text.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
		expect(text).toMatch(/\[truncated: hunk 0 is too long; .*file tool\]$/);
		// The file tool reads the rest, window by window.
		const f = await s.ok("file", { path: "big.txt", startLine: 29_999 });
		expect(f).toMatchObject({
			lines: 30_000,
			startLine: 29_999,
			endLine: 30_000,
			text: `${big[29_998]}\n${big[29_999]}`,
		});
		const first = await s.ok("file", { path: "big.txt" });
		expect(first.startLine).toBe(1);
		expect(first.nextLine).toBe((first.endLine as number) + 1);
		expect((first.text as string).length).toBeLessThanOrEqual(200_000);
	});

	it("diff refuses a path that isn't a file of the comparison, or could be an option", async () => {
		const s = await joined();
		for (const path of [
			"--output=x",
			"-p",
			"../a.txt",
			"/etc/passwd",
			"nope.txt",
		]) {
			const r = await s.refused("diff", { path });
			expect(r.error, path).toBe("invalid");
		}
		const r = await s.refused("diff", { fromHunk: 1 });
		expect(r.error).toBe("invalid");
	});

	it("file: a file at the head (default) or another of the review's commits, a window of lines", async () => {
		const s = await joined();
		const head = await s.ok("file", { path: "a.txt" });
		expect(head).toMatchObject({
			path: "a.txt",
			commit: pr.head(),
			lines: 30,
			startLine: 1,
			endLine: 30,
		});
		expect((head.text as string).split("\n")[1]).toBe("line 2 changed");
		expect(head.nextLine).toBeUndefined();
		const base = await s.ok("file", {
			path: "a.txt",
			commit: pr.mergeBase,
			startLine: 2,
			endLine: 3,
		});
		expect(base).toMatchObject({
			startLine: 2,
			endLine: 3,
			text: "line 2\nline 3",
		});
		const gone = await s.refused("file", {
			path: "new.txt",
			commit: pr.mergeBase,
		});
		expect(gone.error).toBe("not-found");
	});

	it("file refuses a path or commit that isn't safe or isn't the review's", async () => {
		const s = await joined();
		for (const path of [
			"--output=x",
			"-",
			"../../etc/passwd",
			"/etc/passwd",
			"a/../../x",
		]) {
			const r = await s.refused("file", { path });
			expect(r.error, path).toBe("invalid");
		}
		const session = await registry.get(id);
		const repo = (session as unknown as { repo: string }).repo;
		// A commit in the clone that isn't one of the review's (as crb's own
		// data would be): refused, though git has it.
		const other = execFileSync(
			"git",
			["commit-tree", `${pr.mergeBase}^{tree}`, "-m", "not the review's"],
			{
				cwd: repo,
				encoding: "utf8",
				env: {
					...testGitEnv(),
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@example.com",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@example.com",
				},
			},
		).trim();
		for (const commit of [
			"--output=x",
			"HEAD",
			"main",
			"0".repeat(40),
			other,
		]) {
			const r = await s.refused("file", { path: "a.txt", commit });
			expect(r.error, commit).toBe("invalid");
		}
	});

	it("review: each GitHub thread's place on the head, as the page places it, carried past a push; an outdated one says it can't be placed", async () => {
		const h1 = pr.head();
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[25] = "line 26 changed";
		// Line 2 is deleted, three lines go on top: line 26 is now 28.
		lines.splice(1, 1);
		pr.moveHead({ "a.txt": `top 1\ntop 2\ntop 3\n${lines.join("\n")}\n` });
		const h2 = pr.head();
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: h2, baseRefName: "main" }),
					graphql: {
						reviewThreads: [
							reviewThread({ path: "a.txt", line: 26 }, [
								threadComment({ login: "rev", text: "Why 26?", commit: h1 }),
							]),
							reviewThread(
								{
									path: "a.txt",
									line: null,
									originalLine: 2,
									isOutdated: true,
								},
								[threadComment({ login: "rev", text: "And 2?", commit: h1 })],
							),
						],
					},
				},
			},
		});
		await refresh();
		const o = await api("/overview?maxAge=0");
		expect(o.statusCode, o.body).toBe(200);
		const s = await joined();
		const r = (await s.ok("review")).review as {
			head: { commit: string };
			threads: {
				line: number | null;
				outdated: boolean;
				comments: { body: string }[];
				atHead?: Record<string, unknown>;
			}[];
			placementsError?: string;
		};
		expect(r.head.commit).toBe(h2);
		expect(r.placementsError).toBeUndefined();
		const by = (body: string) =>
			r.threads.find((t) => t.comments[0]?.body === body);
		// GitHub's line stays as GitHub gave it; atHead is where crb shows it.
		expect(by("Why 26?")).toMatchObject({
			line: 26,
			atHead: {
				kind: "placed",
				path: "a.txt",
				side: "RIGHT",
				startLine: 28,
				line: 28,
			},
		});
		const outdated = by("And 2?");
		expect(outdated).toMatchObject({ outdated: true });
		// Never put back on GitHub's original line as if it still stood there.
		expect(outdated?.atHead).toMatchObject({ kind: "unplaced", path: "a.txt" });
		expect(outdated?.atHead?.fate).toEqual(expect.any(String));
	});

	it("since view: a binary change and a mode change between patch sets are listed with the page's labels, never counted unchanged", async () => {
		pr.moveHead({ "bin.dat": "\u0000\u0001one", "run.sh": "echo hi\n" });
		await refresh();
		const first = await view();
		await markAll(first);
		const h2 = pr.moveHead(
			{ "bin.dat": "\u0000\u0002two", "run.sh": "echo hi\n" },
			{ executable: ["run.sh"] },
		);
		await refresh();
		const atHead = await view(`?head=${h2}`);
		await markAll(atHead);
		expect((await view("?patchset=2")).patchset).toBe(2);
		const s = await joined();
		const d = (await s.ok("diff", { from: 1, to: 2 })) as unknown as Diff & {
			files: (DiffFile & { changes?: string[]; binary?: boolean })[];
		};
		const paths = d.files.map((f) => f.path);
		expect(paths).toEqual(["bin.dat", "run.sh"]);
		const bin = d.files.find((f) => f.path === "bin.dat");
		const sh = d.files.find((f) => f.path === "run.sh");
		expect(bin?.binary).toBe(true);
		expect(bin?.changes?.length).toBeGreaterThan(0);
		expect(sh?.changes?.join(" ")).toMatch(/mode/i);
		// a.txt and new.txt only.
		expect(d.unchanged).toBe(2);
	});

	it("full diff: a mode change on a changed file comes with the page's label", async () => {
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		lines[1] = "line 2 changed";
		lines[25] = "line 26 changed";
		// The same text, now executable: a mode change against the base.
		pr.moveHead(
			{ "a.txt": `${lines.join("\n")}\n` },
			{ executable: ["a.txt"] },
		);
		await refresh();
		const s = await joined();
		const d = (await s.ok("diff", { path: "a.txt" })) as unknown as Diff;
		expect(d.files[0]?.changes?.join(" ")).toMatch(/mode/i);
		expect(d.files[0]?.hunks).toBe(2);
	});

	it("a push after the reviewer's last pass: review names the PR's head, and diff from 'last' to 'head' shows only what the push changed", async () => {
		const { h2 } = await twoPatchsets();
		const h3 = pr.moveHead({ "c.txt": "c\n" });
		await refresh();
		const s = await joined();
		const r = (await s.ok("review")).review as Record<string, unknown>;
		expect(r).toMatchObject({
			head: { commit: h2 },
			headPatchset: 2,
			lastReviewed: 2,
			prHead: { commit: h3, newer: true },
		});
		const d = (await s.ok("diff", {
			from: "last",
			to: "head",
		})) as unknown as Diff;
		expect(d.comparison).toEqual({ base: h2, head: h3, from: 2, to: null });
		expect(d.files.map((f) => f.path)).toEqual(["c.txt"]);
		expect(d.files[0]?.diff).toBe("@@ -0,0 +1,1 @@\n+c");
		// The head's own full diff has every file.
		const full = (await s.ok("diff", { to: "head" })) as unknown as Diff;
		expect(full.comparison).toMatchObject({ head: h3, from: null });
		expect(full.files.map((f) => f.path)).toEqual([
			"a.txt",
			"b.txt",
			"c.txt",
			"new.txt",
		]);
		// file reads the PR's head, which review names.
		const f = await s.ok("file", { path: "c.txt", commit: h3 });
		expect(f.text).toBe("c");
	});

	it("file refuses a file over its size cap before reading it, and decodes as the page does", async () => {
		const big = "z".repeat(MAX_FILE_BYTES + 1);
		// Not valid UTF-8: the page shows it as latin1.
		pr.moveHead({
			"huge.txt": big,
			"latin.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
		});
		await refresh();
		const s = await joined();
		const r = await s.refused("file", { path: "huge.txt" });
		expect(r).toMatchObject({
			error: "not-found",
			message: expect.stringContaining("cap"),
		});
		const ok = await s.ok("file", { path: "latin.txt" });
		expect(ok.text).toBe("caf\u00e9");
	});

	it("since my last pass with nothing pushed: diff from 'last' to 'head' says nothingPushed, never the last pass itself", async () => {
		const { h2 } = await twoPatchsets();
		const s = await joined();
		const r = (await s.ok("review")).review as Record<string, unknown>;
		expect(r).toMatchObject({ prHead: { commit: h2, newer: false } });
		const d = (await s.ok("diff", {
			from: "last",
			to: "head",
		})) as unknown as Diff & {
			nothingPushed?: number;
		};
		expect(d.nothingPushed).toBe(2);
		expect(d.files).toEqual([]);
		// With a path too: nothing pushed, never "isn't a file" (CAR-442).
		const one = (await s.ok("diff", {
			from: "last",
			to: "head",
			path: "b.txt",
		})) as unknown as Diff & { nothingPushed?: number };
		expect(one.nothingPushed).toBe(2);
		expect(one.files).toEqual([]);
		// An explicit from still compares, as asked.
		const explicit = (await s.ok("diff", {
			from: 1,
			to: "head",
		})) as unknown as Diff;
		expect(explicit.files.map((f) => f.path)).toEqual(["b.txt"]);
	});

	it("to 'head' with the head unmoved is the review's own snapshot, even after the base branch moved", async () => {
		const { h2 } = await twoPatchsets();
		// The base branch moves to the PR's head: today's merge base differs.
		pr.moveMain(h2);
		await refresh();
		const s = await joined();
		const d = (await s.ok("diff", { to: "head" })) as unknown as Diff;
		expect(d.comparison).toMatchObject({
			base: pr.mergeBase,
			head: h2,
			from: null,
			to: 2,
		});
		expect(d.files.map((f) => f.path)).toEqual(["a.txt", "b.txt", "new.txt"]);
	});

	it("review: placing the resolved threads failing in the session reaches each resolved thread's atHead", async () => {
		const real = ThreadPlacer.prototype.inputs;
		const spy = vi
			.spyOn(ThreadPlacer.prototype, "inputs")
			.mockImplementation(function (this: ThreadPlacer, ...args) {
				const [, threads] = args;
				if (threads.some((t) => t.resolved)) {
					return Promise.reject(new Error("placer boom"));
				}
				return real.apply(this, args);
			});
		try {
			pr.scenario({
				prs: {
					12: {
						view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
						graphql: {
							reviewThreads: [
								reviewThread({ path: "a.txt", line: 2 }, [
									threadComment({
										login: "rev",
										text: "Open",
										commit: pr.head(),
									}),
								]),
								reviewThread({ path: "a.txt", line: 26, isResolved: true }, [
									threadComment({
										login: "rev",
										text: "Done",
										commit: pr.head(),
									}),
								]),
							],
						},
					},
				},
			});
			const o = await api("/overview?maxAge=0");
			expect(o.statusCode, o.body).toBe(200);
			const s = await joined();
			const r = (await s.ok("review")).review as {
				threads: { resolved: boolean; atHead: Record<string, unknown> }[];
			};
			const open = r.threads.find((t) => !t.resolved);
			const done = r.threads.find((t) => t.resolved);
			expect(open?.atHead).toMatchObject({ kind: "placed", line: 2 });
			expect(done?.atHead).toEqual({
				kind: "unknown",
				why: "resolved threads couldn't be placed (placer boom)",
			});
		} finally {
			spy.mockRestore();
		}
	});

	it("file: a NUL past git's first 8000 bytes is text, as the page shows it", async () => {
		pr.moveHead({ "late.txt": `${"a".repeat(9000)}\u0000tail\n` });
		await refresh();
		const s = await joined();
		const f = await s.ok("file", { path: "late.txt" });
		expect(f.lines).toBe(1);
		const early = pr.moveHead({ "early.txt": "\u0000head\n" });
		await refresh();
		const r = await s.refused("file", { path: "early.txt", commit: early });
		expect(r).toMatchObject({
			error: "not-found",
			message: expect.stringContaining("binary"),
		});
	});

	it("since view: only what changed between the patch sets, as the page shows it; lines left unreviewed at the earlier one are no part of it (CAR-444)", async () => {
		// PS1: only a.txt's first change reviewed; line 26 and new.txt not.
		await twoPatchsets(false);
		const s = await joined();
		const d = (await s.ok("diff", { from: 1, to: 2 })) as unknown as {
			files: {
				path: string;
				changed?: boolean;
				diff: string;
				notReviewedThen?: unknown;
			}[];
			unchanged?: number;
		};
		// The files the page's since view shows, and no others.
		const ps2 = await view("?patchset=2");
		const pageShows: string[] = [];
		for (const f of ps2.files) {
			const res = await api(
				`/files/${f.index}/hunks?revision=${ps2.revision}&from=1`,
			);
			expect(res.statusCode, res.body).toBe(200);
			if ((res.json() as FileHunks).hunks.length > 0) pageShows.push(f.path);
		}
		expect(pageShows).toEqual(["b.txt"]);
		expect(d.files.map((f) => f.path)).toEqual(pageShows);
		// a.txt and new.txt didn't change since PS1: nothing to show.
		expect(d.unchanged).toBe(2);
		for (const f of d.files) expect(f).not.toHaveProperty("notReviewedThen");
		expect(d.files[0]).toMatchObject({ changed: true });
		expect(d.files[0]?.diff).toContain("+b");
	});

	describe("cluster layouts (CAR-240): clusters, split, merge, reset", () => {
		type Out = {
			id: string;
			old: Ranges;
			new: Ranges;
			lines: number;
			reviewed: number;
			crossedOff: number;
		};
		type FileOut = { path: string; layout: string; clusters: Out[] };
		/** a.txt with line 2 and lines 10–13 changed: a cluster of eight lines to split. */
		const longCluster = async () => {
			const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
			lines[1] = "line 2 changed";
			for (const i of [9, 10, 11, 12]) lines[i] = `line ${i + 1} new`;
			const head = pr.moveHead({ "a.txt": `${lines.join("\n")}\n` });
			await refresh();
			return head;
		};
		const fileOf = (r: Record<string, unknown>, path = "a.txt") =>
			(r.files as FileOut[]).find((f) => f.path === path) as FileOut;
		/** The progress ref's events, as stored. */
		const events = async () => {
			const session = await registry.get(id);
			const repo = (session as unknown as { repo: string }).repo;
			const ref = execFileSync(
				"git",
				[
					"for-each-ref",
					"--format=%(refname)",
					`refs/crb/reviews/${id}/reviewers/`,
				],
				{ cwd: repo, encoding: "utf8", env: testGitEnv() },
			)
				.split("\n")
				.find((r) => r.endsWith("/progress"));
			return ref ? new RefStore(repo).readEvents(ref) : [];
		};
		/** The events that store marks. */
		const MARKS = [
			"cluster-state",
			"lines-state",
			"line-marks",
			"since-lines-state",
		];
		const marks = (p: Record<string, unknown>) =>
			(p.files as Record<string, unknown>[]).map(
				({ path, reviewed, unreviewed, crossedOff }) => ({
					path,
					reviewed,
					unreviewed,
					crossedOff,
				}),
			);

		it("the agent is told of clusters, split, merge and reset; writes only on the reviewer's ask", async () => {
			const client = await connect();
			const { tools } = await client.listTools();
			const byName = new Map(tools.map((t) => [t.name, t.description]));
			for (const name of ["clusters", "split", "merge", "reset"]) {
				expect(byName.has(name), name).toBe(true);
			}
			for (const name of ["split", "merge", "reset"]) {
				expect(byName.get(name)).toMatch(/^Only when the reviewer asks: /);
				expect(byName.get(name)).toContain("Never marks anything.");
			}
		});

		it("split then merge: clusters change, no line's mark changes", async () => {
			await longCluster();
			const v = await view();
			// The line 2 cluster reviewed, the long one not.
			await mark(v, keyOf(v, "a.txt"));
			const s = await joined();
			const markEvents = (await events()).filter((e) =>
				MARKS.includes(e.type as string),
			).length;
			expect(markEvents).toBeGreaterThan(0);
			const before = await s.ok("progress");
			const listed = fileOf(await s.ok("clusters"));
			expect(listed.layout).toBe("default");
			const long = listed.clusters.find((c) => c.lines === 8) as Out;
			expect(long).toMatchObject({
				old: [[10, 13]],
				new: [[10, 13]],
				reviewed: 0,
				crossedOff: 0,
			});
			expect(listed.clusters.find((c) => c.lines === 2)).toMatchObject({
				reviewed: 2,
			});
			const split = (await s.ok("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 11 },
				to: { side: "RIGHT", line: 12 },
			})) as unknown as FileOut;
			expect(split.layout).toBe("custom");
			expect(split.clusters.length).toBeGreaterThan(listed.clusters.length);
			// Every changed line still in exactly one cluster.
			expect(split.clusters.reduce((n, c) => n + c.lines, 0)).toBe(
				listed.clusters.reduce((n, c) => n + c.lines, 0),
			);
			const middle = split.clusters.find((c) =>
				c.new.some(([a, b]) => a <= 11 && 12 <= b),
			) as Out;
			expect(middle.new).toEqual([[11, 12]]);
			const after = await s.ok("progress");
			expect(marks(after)).toEqual(marks(before));
			expect(after.lines).toEqual(before.lines);
			const total = (p: Record<string, unknown>) =>
				(p.clusters as { total: number }).total;
			expect(total(after)).toBe(
				total(before) + split.clusters.length - listed.clusters.length,
			);
			// Merge the long cluster's pieces back into one.
			const ids = split.clusters
				.filter((c) => c.reviewed === 0)
				.map((c) => c.id);
			const merged = (await s.ok("merge", {
				path: "a.txt",
				ids,
			})) as unknown as FileOut;
			expect(merged.clusters.map((c) => c.lines).sort()).toEqual(
				listed.clusters.map((c) => c.lines).sort(),
			);
			// Back at the default: nothing stored (undo, not a stack).
			expect(merged.layout).toBe("default");
			const end = await s.ok("progress");
			expect(marks(end)).toEqual(marks(before));
			expect(total(end)).toBe(total(before));
			// Reset: the default layout, still no mark moved.
			const reset = (await s.ok("reset", {
				path: "a.txt",
			})) as unknown as FileOut;
			expect(reset.layout).toBe("default");
			expect(marks(await s.ok("progress"))).toEqual(marks(before));
			// The edits wrote layouts only, the reset none (nothing to reset):
			// no mark event.
			const written = (await events()).map((e) => e.type as string);
			expect(written.filter((t) => t === "cluster-layout")).toHaveLength(2);
			expect(written.filter((t) => MARKS.includes(t))).toHaveLength(markEvents);
		});

		it("split refuses a row that isn't changed (refused, reason)", async () => {
			await longCluster();
			const s = await joined();
			const r = await s.refused("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 5 },
				to: { side: "RIGHT", line: 11 },
			});
			expect(r.error).toBe("refused");
			expect(r.message).toContain("RIGHT 5");
			const backwards = await s.refused("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 12 },
				to: { side: "RIGHT", line: 11 },
			});
			expect(backwards).toMatchObject({ error: "refused" });
			// Nothing written: no patch set started, no layout.
			const types = (await events()).map((e) => e.type);
			expect(types).not.toContain("cluster-layout");
			expect(types).not.toContain("patchset-started");
		});

		it("merge refuses non-adjacent ids naming the missing", async () => {
			await longCluster();
			const s = await joined();
			const split = (await s.ok("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 11 },
				to: { side: "RIGHT", line: 12 },
			})) as unknown as FileOut;
			const long = split.clusters.filter((c) =>
				[...c.old, ...c.new].some(([a]) => a >= 10),
			);
			expect(long.length).toBe(3);
			const [first, middle, last] = long as [Out, Out, Out];
			const r = await s.refused("merge", {
				path: "a.txt",
				ids: [first.id, last.id],
			});
			expect(r.error).toBe("refused");
			expect(r.message).toContain(middle.id);
			const unknown = await s.refused("merge", {
				path: "a.txt",
				ids: [first.id, "o999"],
			});
			expect(unknown).toMatchObject({ error: "refused" });
			expect(unknown.message).toContain("o999");
		});

		it("untrusted input is refused cleanly: paths, rows, ids", async () => {
			await longCluster();
			const s = await joined();
			const cases: Record<string, unknown>[] = [
				{
					name: "split",
					path: "nope.txt",
					from: { side: "RIGHT", line: 11 },
					to: { side: "RIGHT", line: 11 },
				},
				{
					name: "split",
					path: "--output=x",
					from: { side: "RIGHT", line: 11 },
					to: { side: "RIGHT", line: 11 },
				},
				{
					name: "split",
					path: "a.txt",
					from: { side: "UP", line: 11 },
					to: { side: "RIGHT", line: 11 },
				},
				{
					name: "split",
					path: "a.txt",
					from: { side: "RIGHT", line: 0 },
					to: { side: "RIGHT", line: 11 },
				},
				{
					name: "split",
					path: "a.txt",
					from: { side: "RIGHT", line: 1.5 },
					to: { side: "RIGHT", line: 11 },
				},
				{
					name: "split",
					path: "a.txt",
					from: { side: "RIGHT", line: 11, x: 1 },
					to: { side: "RIGHT", line: 11 },
				},
				{ name: "merge", path: "a.txt", ids: ["o10"] },
				{ name: "merge", path: "a.txt", ids: ["o10", "x".repeat(33)] },
				{
					name: "merge",
					path: "a.txt",
					ids: Array.from({ length: 2001 }, (_, i) => `n${i}`),
				},
				{ name: "reset", path: "" },
				{ name: "reset", path: "nope.txt" },
			];
			for (const { name, ...args } of cases) {
				const r = await s.raw(name as string, args);
				expect(r.error, `${name} ${JSON.stringify(args).slice(0, 200)}`).toBe(
					true,
				);
				expect(r.text).not.toBe("");
			}
			const types = (await events()).map((e) => e.type);
			expect(types).not.toContain("cluster-layout");
		});

		it("an edit on an unstarted head starts its patch set", async () => {
			await longCluster();
			const s = await joined();
			expect((await view()).patchset).toBeNull();
			await s.ok("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 11 },
				to: { side: "RIGHT", line: 12 },
			});
			const v = await view();
			expect(v.patchset).toBe(1);
			// Its layout shows on the page's review, no mark on any cluster.
			expect(v.files.find((f) => f.path === "a.txt")?.layout).toBeTruthy();
			expect(
				v.files.flatMap((f) => f.clusters.map((c) => c.state)),
			).not.toContain("reviewed");
		});

		it("written by ai with the agent", async () => {
			await longCluster();
			const s = await joined();
			await s.ok("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 11 },
				to: { side: "RIGHT", line: 12 },
			});
			const layout = (await events()).filter(
				(e) => e.type === "cluster-layout",
			);
			expect(layout).toHaveLength(1);
			expect(layout[0]).toMatchObject({
				by: "ai",
				agent: { name: "carbonless · main", via: "mcp" },
			});
			const cuts = (layout[0] as unknown as { cuts: { by: string }[] }).cuts;
			expect(cuts.every((c) => c.by === "carbonless · main")).toBe(true);
		});

		it("no setting needed", async () => {
			// The Advanced switch is the page's own (per browser): the server
			// has none, and the tools answer without one.
			await longCluster();
			const s = await joined();
			const r = await s.ok("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 11 },
				to: { side: "RIGHT", line: 12 },
			});
			expect(r.layout).toBe("custom");
		});

		it("acts on the session's snapshot, the latest patch set, after a push (the head the page offers)", async () => {
			await longCluster();
			const s = await joined();
			await s.ok("split", {
				path: "a.txt",
				from: { side: "RIGHT", line: 11 },
				to: { side: "RIGHT", line: 12 },
			});
			const ps1 = fileOf(await s.ok("clusters"));
			pr.moveHead({ "c.txt": "c\n" });
			await refresh();
			// The session stays on PS1 until the reviewer acts on the push:
			// clusters and progress read it, and count its layout clusters.
			expect((await view()).patchset).toBe(1);
			expect(fileOf(await s.ok("clusters"))).toEqual(ps1);
			const p = await s.ok("progress");
			expect((p.clusters as { total: number }).total).toBe(
				ps1.clusters.length + 1,
			);
			await s.ok("reset", { path: "a.txt" });
			expect(fileOf(await s.ok("clusters")).layout).toBe("default");
			expect((await view()).patchset).toBe(1);
		});
	});
});
