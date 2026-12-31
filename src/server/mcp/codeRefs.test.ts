import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView, release, type Scenario } from "../../../test/fake-gh/scenario";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import { dimension } from "../../../test/triage";
import { type CodeAddress, parseCodeAddress } from "../../shared/codeRef";
import type { ReviewView } from "../../shared/types";
import { badCodeLinks } from "../agent/codeLinks";
import { buildApp } from "../app";
import { clonePath, isCloning } from "../clone";
import { SessionRegistry } from "../registry";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** The address in a link `ref` returned. */
const addressOf = (link: unknown): CodeAddress => {
	const m = /^\[(.+)\]\((.+)\)$/.exec(String(link));
	const a = parseCodeAddress(m?.[2] ?? "");
	if (!a) throw new Error(`no address in ${String(link)}`);
	return a;
};

/**
 * Agent code references (CAR-267) through crb's MCP, against real clones:
 * `ref`, the check on every text the agent sends, and reads of other PRs.
 * acme/widget#12 is under review; #13 sits on it and adds up.ts; acme/api
 * is another repo (the fake serves the same commits under that name).
 */
describe("/mcp code references", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;
	let clients: Client[];
	/** #13's head, on #12's. */
	let upper: string;

	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: pr.repo.path,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
	/** A commit on `parent` with these files, no branch on it. */
	const commitOn = (parent: string, files: Record<string, string>) => {
		const env = { ...testGitEnv(), GIT_INDEX_FILE: `${pr.repo.path}/.idx` };
		const run = (args: string[], input?: string) =>
			execFileSync("git", args, {
				cwd: pr.repo.path,
				encoding: "utf8",
				env,
				...(input === undefined ? {} : { input }),
			}).trim();
		run(["read-tree", parent]);
		for (const [path, text] of Object.entries(files)) {
			const blob = run(["hash-object", "-w", "--stdin"], text);
			run(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
		}
		return run(["commit-tree", run(["write-tree"]), "-p", parent, "-m", "x"]);
	};
	const scenario = (over: Partial<Scenario> = {}) =>
		pr.scenario({
			prs: {
				12: {
					view: prView({
						number: 12,
						headRefOid: pr.head(),
						headRefName: "one",
						baseRefName: "main",
					}),
				},
				13: {
					view: prView({
						number: 13,
						title: "On top",
						url: "https://github.com/acme/widget/pull/13",
						headRefOid: upper,
						headRefName: "two",
						baseRefName: "one",
					}),
				},
				87: {
					view: prView({
						number: 87,
						url: "https://github.com/acme/api/pull/87",
						headRefOid: upper,
						headRefName: "api",
						baseRefName: "main",
					}),
				},
			},
			...over,
		});

	beforeEach(async () => {
		pr = createPrFixture({
			base: { files: { "old name.ts": "one\ntwo\nthree\nfour\nfive\n" } },
			pr: {
				rename: { "old name.ts": "src/new (name).ts" },
				files: { "src/new (name).ts": "one\nTWO\nthree\nfour\nfive\n" },
			},
		});
		git("update-ref", "refs/heads/one", pr.head());
		upper = commitOn(pr.head(), {
			"up.ts": "export const up = 1;\n  // two\n",
		});
		git("update-ref", "refs/pull/13/head", upper);
		git("update-ref", "refs/pull/87/head", upper);
		scenario();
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

	const api = async (url: string, method = "GET", payload?: unknown) => {
		const res = await app.inject({
			method: method as "GET",
			url: `/api/r/${id}${url}`,
			headers: { host },
			...(payload === undefined ? {} : { payload: payload as object }),
		});
		expect(res.statusCode, res.body).toBeLessThan(300);
		return res.json();
	};
	const joined = async () => {
		const client = new Client({ name: "test-session", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`http://${host}/mcp`)),
		);
		clients.push(client);
		const call = async (name: string, args: Record<string, unknown>) => {
			const r = await client.callTool({ name, arguments: args });
			const [first] = r.content as { type: string; text: string }[];
			return {
				error: r.isError === true,
				value: JSON.parse(first?.text ?? "") as Record<string, unknown>,
			};
		};
		const review = `http://${host}/r/${id}`;
		const asked = await call("attach", { review, name: "s" });
		const request = asked.value.request as string;
		await api(`/agent/join/${request}`, "POST", { approve: true });
		const { token } = (await call("attach", { review, name: "s", request }))
			.value;
		return {
			ok: async (name: string, args: Record<string, unknown> = {}) => {
				const r = await call(name, { token, ...args });
				expect(r.error, `${name}: ${JSON.stringify(r.value)}`).toBe(false);
				return r.value;
			},
			refused: async (name: string, args: Record<string, unknown>) => {
				const r = await call(name, { token, ...args });
				expect(r.error, `${name}: ${JSON.stringify(r.value)}`).toBe(true);
				return r.value as { error: string; message: string };
			},
		};
	};
	type Joined = Awaited<ReturnType<typeof joined>>;
	let asks = 0;
	/** The reviewer asks about the whole review, in a comparison; the session takes it. */
	const ask = async (s: Joined, view?: unknown) => {
		const opened = await api("/agent/threads").then(
			(r: { threads: { id: string; anchor: { subject: string } }[] }) =>
				r.threads.find((t) => t.anchor.subject === "review"),
		);
		const body = {
			clientId: `q${++asks}`,
			text: "Where is it?",
			...(view ? { view } : {}),
		};
		if (opened) await api(`/agent/threads/${opened.id}/messages`, "POST", body);
		else await api("/agent/threads", "POST", { ...body, review: true });
		const next = await s.ok("next");
		return {
			thread: next.thread as string,
			replyTo: next.replyTo as string,
		};
	};
	const refsIn = (clone: string) =>
		execFileSync("git", ["for-each-ref", "refs/crb"], {
			cwd: clone,
			encoding: "utf8",
			env: testGitEnv(),
		});

	describe("ref", () => {
		it("links to this PR's lines at the head, once they are the ones meant", async () => {
			const s = await joined();
			const { link } = await s.ok("ref", {
				path: "a.txt",
				startLine: 2,
				line: 3,
				// Space at either end doesn't count.
				expect: ["  line 2 changed", "line 3 "],
			});
			expect(link).toMatch(/^\[a\.txt:2–3\]\(crb:code\//);
			expect(addressOf(link)).toEqual({
				owner: "acme",
				repo: "widget",
				number: 12,
				commit: pr.head(),
				path: "a.txt",
				start: 2,
				end: 3,
				side: "RIGHT",
			});
		});

		it("links to removed lines on the merge base, a renamed file's by its old path", async () => {
			const s = await joined();
			for (const path of ["src/new (name).ts", "old name.ts"]) {
				const { link } = await s.ok("ref", {
					path,
					side: "LEFT",
					line: 2,
					expect: ["two"],
				});
				expect(link).toMatch(/^\[old name\.ts:2\]/);
				expect(addressOf(link)).toMatchObject({
					path: "old name.ts",
					side: "LEFT",
					base: pr.mergeBase,
					commit: pr.head(),
				});
			}
			const { link } = await s.ok("ref", {
				path: "src/new (name).ts",
				line: 2,
				expect: ["TWO"],
			});
			expect(addressOf(link).path).toBe("src/new (name).ts");
		});

		it("refuses lines that aren't the ones meant, with the real ones", async () => {
			const s = await joined();
			const r = await s.refused("ref", {
				path: "a.txt",
				startLine: 2,
				line: 3,
				expect: ["line 26 changed", "line 27"],
			});
			expect(r.error).toBe("invalid");
			expect(r.message).toContain('["line 2 changed","line 3"]');
			// Fewer lines than the range is no match either.
			expect(
				(
					await s.refused("ref", {
						path: "a.txt",
						startLine: 2,
						line: 3,
						expect: ["line 2 changed"],
					})
				).message,
			).toContain("aren't the lines you expect");
		});

		it("refuses a file the PR doesn't change, lines that don't exist and a side the file hasn't", async () => {
			const s = await joined();
			const refused = async (args: Record<string, unknown>) =>
				(await s.refused("ref", { expect: ["x"], ...args })).message;
			expect(await refused({ path: "up.ts", line: 1 })).toMatch(
				/acme\/widget#12 doesn't change up\.ts/,
			);
			expect(await refused({ path: "a.txt", line: 31 })).toMatch(
				/only 30 lines/,
			);
			expect(await refused({ path: "new.txt", side: "LEFT", line: 1 })).toMatch(
				/There is no new\.txt on the old side/,
			);
			expect(await refused({ path: "a.txt", startLine: 3, line: 2 })).toMatch(
				/startLine is after line/,
			);
			for (const path of ["../a.txt", "/etc/passwd", "--output=x", "a\nb"]) {
				expect(await refused({ path, line: 1 })).toMatch(/path must be/);
			}
		});

		it("names the comparison the question was asked in, the since view too", async () => {
			const h1 = pr.head();
			const mark = async (query: string) => {
				const v = (await api(`/review${query}`)) as ReviewView;
				await api("/review/states", "POST", {
					revision: v.revision,
					changes: v.files.flatMap((f) =>
						f.clusters.map((c) => ({ key: c.key, state: "reviewed" })),
					),
				});
			};
			await mark("");
			const h2 = pr.moveHead({ "b.txt": "b\n" });
			await api("/refresh", "POST");
			await mark(`?head=${h2}`);
			const s = await joined();
			const refTo = async (path: string, line: string) =>
				addressOf((await s.ok("ref", { path, line: 1, expect: [line] })).link);
			await ask(s, { target: { patchset: 2 }, from: { patchset: 1 } });
			expect(await refTo("b.txt", "b")).toMatchObject({ commit: h2, from: h1 });
			// The since view leaves this file out: its lines show in the full diff.
			const unchanged = await refTo("new.txt", "new");
			expect(unchanged.commit).toBe(h2);
			expect(unchanged.from).toBeUndefined();
		});

		it("links to removed lines from a since view: the merge base's path, however the file was renamed since", async () => {
			const api2 = async (query: string) => {
				const v = (await api(`/review${query}`)) as ReviewView;
				await api("/review/states", "POST", {
					revision: v.revision,
					changes: v.files.flatMap((f) =>
						f.clusters.map((c) => ({ key: c.key, state: "reviewed" })),
					),
				});
			};
			const NOW = "src/new (name).ts";
			await api2("");
			// PS2 edits the file PS1 had renamed; PS3 renames it again.
			const h2 = pr.moveHead({ [NOW]: "one\nTWO\nthree\nfour\nFIVE\n" });
			await api("/refresh", "POST");
			await api2(`?head=${h2}`);
			const h3 = pr.moveHead({
				[NOW]: null,
				"src/again.ts": "one\nTWO\nthree\nfour\nFIVE\n",
			});
			await api("/refresh", "POST");
			await api2(`?head=${h3}`);
			const s = await joined();
			const left = async (path: string) =>
				addressOf(
					(await s.ok("ref", { path, side: "LEFT", line: 2, expect: ["two"] }))
						.link,
				);
			const q = await ask(s, {
				target: { patchset: 2 },
				from: { patchset: 1 },
			});
			for (const path of [NOW, "old name.ts"]) {
				expect(await left(path), path).toMatchObject({
					path: "old name.ts",
					side: "LEFT",
					base: pr.mergeBase,
					commit: h2,
				});
			}
			await s.ok("reply", { ...q, text: "Done." });
			await ask(s, { target: { patchset: 3 }, from: { patchset: 2 } });
			// Its name now, at the base, and in the patch set compared from.
			for (const path of ["src/again.ts", "old name.ts", NOW]) {
				expect(await left(path), path).toMatchObject({
					path: "old name.ts",
					base: pr.mergeBase,
					commit: h3,
				});
			}
		});

		it("links to another PR of this repo at its current head, and starts no review there either", async () => {
			const s = await joined();
			const refsBefore = refsIn(clonePath("acme", "widget"));
			const args = { pr: 13, path: "up.ts", line: 1 };
			const { link } = await s.ok("ref", {
				...args,
				expect: ["export const up = 1;"],
			});
			expect(link).toMatch(/^\[#13 up\.ts:1\]/);
			expect(addressOf(link)).toMatchObject({ number: 13, commit: upper });
			// A read: this repo's clone holds the reviewer's data, and none is
			// written; no review of #13 opens.
			expect(refsIn(clonePath("acme", "widget"))).toBe(refsBefore);
			expect(registry.openIds()).toEqual([id]);
			// #13 sits on #12: #12's own change isn't #13's.
			expect(
				(
					await s.refused("ref", {
						pr: 13,
						path: "a.txt",
						line: 2,
						expect: ["line 2 changed"],
					})
				).message,
			).toMatch(/acme\/widget#13 doesn't change a\.txt/);
			// This PR's numbers don't pass for another's.
			expect(
				(await s.refused("ref", { ...args, expect: ["new"] })).message,
			).toContain("export const up = 1;");
		});

		it("clones another repo first, and starts no review there", async () => {
			const s = await joined();
			expect(existsSync(clonePath("acme", "api"))).toBe(false);
			const { link } = await s.ok("ref", {
				repo: "acme/api",
				pr: 87,
				path: "up.ts",
				line: 2,
				expect: ["// two"],
			});
			expect(link).toMatch(/^\[acme\/api#87 up\.ts:2\]/);
			expect(addressOf(link)).toMatchObject({ owner: "acme", repo: "api" });
			expect(refsIn(clonePath("acme", "api"))).toBe("");
			expect(registry.openIds()).toEqual([id]);
		});

		it("links to a merged PR against the base GitHub recorded", async () => {
			const s = await joined();
			git("update-ref", "refs/heads/one", upper);
			const merged = prView({
				number: 13,
				url: "https://github.com/acme/widget/pull/13",
				state: "MERGED",
				headRefOid: upper,
				headRefName: "two",
				baseRefName: "one",
				baseRefOid: pr.head(),
			});
			scenario({
				prs: {
					12: { view: prView({ headRefOid: pr.head(), baseRefName: "main" }) },
					13: { view: merged },
				},
			});
			const { link } = await s.ok("ref", {
				pr: 13,
				path: "up.ts",
				line: 1,
				expect: ["export const up = 1;"],
			});
			expect(addressOf(link).commit).toBe(upper);
			// Against `one` as it is now, which took #13 in, it changes nothing.
			const d = await s.ok("diff", { pr: 13 });
			expect((d.comparison as { base: string }).base).toBe(pr.head());
		});

		it("says a PR can't be read: none of that number, a bad repo, GitHub down", async () => {
			const s = await joined();
			const at = { path: "up.ts", line: 1, expect: ["x"] };
			expect(await s.refused("ref", { ...at, pr: 999 })).toMatchObject({
				error: "not-found",
				message: expect.stringMatching(/acme\/widget#999 not found/),
			});
			expect(
				(await s.refused("ref", { ...at, repo: "acme/api" })).message,
			).toBe("repo needs pr: the pull request to read there");
			for (const repo of [
				"acme",
				"acme/../x",
				"https://evil.com/a/b",
				"-a/b",
			]) {
				expect(
					(await s.refused("ref", { ...at, repo, pr: 1 })).message,
					repo,
				).toMatch(/repo must be a GitHub repository/);
			}
			expect(pr.ghLog()).not.toMatch(/evil/);
			scenario({ unavailable: { match: "87", times: "always" } });
			expect(
				await s.refused("ref", { ...at, repo: "acme/api", pr: 87 }),
			).toMatchObject({ error: "unavailable" });
		});
	});

	describe("file and diff with pr", () => {
		it("read another PR at its head, and only its own commits", async () => {
			const s = await joined();
			const d = (await s.ok("diff", { pr: 13 })) as {
				pr: string;
				comparison: { base: string; head: string };
				files: { path: string }[];
			};
			expect(d.pr).toBe("acme/widget#13");
			expect(d.comparison).toEqual({
				base: pr.head(),
				head: upper,
				from: null,
				to: null,
			});
			expect(d.files.map((f) => f.path)).toEqual(["up.ts"]);
			expect(await s.ok("file", { pr: 13, path: "up.ts", endLine: 1 })).toEqual(
				{
					pr: "acme/widget#13",
					path: "up.ts",
					commit: upper,
					lines: 2,
					startLine: 1,
					endLine: 1,
					text: "export const up = 1;",
				},
			);
			expect(
				(
					await s.ok("file", {
						pr: 13,
						path: "new.txt",
						commit: d.comparison.base,
					})
				).text,
			).toBe("new");
			expect(
				(
					await s.refused("file", {
						pr: 13,
						path: "a.txt",
						commit: pr.mergeBase,
					})
				).message,
			).toMatch(/commit must be the head, base or merge base/);
			expect(
				(await s.refused("diff", { pr: 13, from: "last" })).message,
			).toMatch(/from and to are the reviewer's patch sets/);
		});

		it("take this PR's own number for this PR", async () => {
			const s = await joined();
			const d = await s.ok("diff", { repo: "ACME/widget", pr: 12 });
			expect(d.pr).toBeUndefined();
			expect((d.comparison as { head: string }).head).toBe(pr.head());
		});
	});

	describe("the check on the agent's texts", () => {
		const X = "0123456789".repeat(4);
		const code = (over: {
			repo?: string;
			pr?: number;
			commit?: string;
			at?: string;
		}) =>
			`crb:code/${over.repo ?? "acme/widget"}/${over.pr ?? 12}/${over.commit ?? pr.head()}/${over.at ?? "a.txt:2"}`;

		it("lets a reply with good links through, as written", async () => {
			const s = await joined();
			const q = await ask(s);
			const { link } = await s.ok("ref", {
				pr: 13,
				path: "up.ts",
				line: 1,
				expect: ["export const up = 1;"],
			});
			const text = `See ${String(link)}, [this](${code({})}) and nope.ts:900.`;
			await s.ok("reply", { ...q, text });
			const { threads } = (await api("/agent/threads")) as {
				threads: { messages: { text: string }[] }[];
			};
			expect(threads[0]?.messages.at(-1)?.text).toBe(text);
		});

		it.each([
			["not an address", () => "crb:code/x", /not a code link/],
			["no such file", () => code({ at: "nope.ts:1" }), /there is no nope\.ts/],
			["a line past its end", () => code({ at: "a.txt:31" }), /only 30 lines/],
			[
				"no such commit",
				() => code({ commit: X }),
				/GitHub has no commit 0123456/,
			],
			["no such PR", () => code({ pr: 999 }), /no acme\/widget#999/],
			[
				"no such PR elsewhere",
				() => code({ repo: "acme/api", pr: 999 }),
				/no acme\/api#999/,
			],
			[
				"no such file in a repo never cloned",
				() => code({ repo: "acme/api", pr: 87, at: "nope.ts:1" }),
				/there is no nope\.ts/,
			],
			[
				"a from that is no patch set",
				() => `${code({})}?from=${pr.mergeBase}`,
				/no patch set's head/,
			],
			[
				"removed lines on a base that is no commit",
				() => `${code({})}?side=LEFT&base=${X}`,
				/no commit/,
			],
		])("refuses a reply with %s, storing nothing", async (_, href, why) => {
			const s = await joined();
			const q = await ask(s);
			const before = await api("/agent/threads");
			const r = await s.refused("reply", {
				...q,
				text: `Good: [a](${code({})}). Bad: [b](${href()}).`,
			});
			expect(r.error).toBe("invalid");
			expect(r.message).toMatch(why);
			expect(r.message).toContain(href());
			expect(await api("/agent/threads")).toEqual(before);
			// The check never clones.
			expect(existsSync(clonePath("acme", "api"))).toBe(false);
			// Fixed, it goes through.
			await s.ok("reply", { ...q, text: `Good: [a](${code({})}).` });
		});

		it("lets links through that can't be checked now: GitHub down", async () => {
			const s = await joined();
			const q = await ask(s);
			const text = `[x](${code({ commit: X })}) [y](${code({ repo: "acme/api", pr: 87 })})`;
			scenario({ unavailable: { match: "CodeAt", times: "always" } });
			await s.ok("reply", { ...q, text });
		});

		it("never waits for a clone that is running", async () => {
			const s = await joined();
			const q = await ask(s);
			scenario({ hold: ["clone"] });
			const at = { repo: "acme/api", pr: 87 };
			const ref = s.ok("ref", {
				...at,
				path: "up.ts",
				line: 1,
				expect: ["export const up = 1;"],
			});
			await vi.waitFor(() => expect(isCloning("acme", "api")).toBe(true), {
				timeout: 20_000,
			});
			await s.ok("reply", {
				...q,
				text: `[x](${code({ ...at, commit: upper, at: "up.ts:1" })})`,
			});
			expect(isCloning("acme", "api")).toBe(true);
			release(process.env.CRB_FAKE_GH as string, "clone");
			await ref;
		});

		describe("a commit under a PR it isn't of", () => {
			/** #12 with these force-pushes in its timeline (null: GitHub forgot the commit). */
			const pushed = (...before: (string | null)[]) => ({
				prs: {
					12: {
						view: prView({
							number: 12,
							headRefOid: pr.head(),
							headRefName: "one",
							baseRefName: "main",
						}),
						graphql: {
							timelineItems: before.map((oid) => ({
								__typename: "HeadRefForcePushedEvent",
								createdAt: "2026-01-01T00:00:00Z",
								beforeCommit: oid === null ? null : { oid },
								afterCommit: { oid: pr.head() },
							})),
						},
					},
				},
			});
			const foreign = () => code({ commit: upper, at: "up.ts:1" });

			it("is refused once proven, naming both; #13's own link to it is fine", async () => {
				const s = await joined();
				// In the clone, as after any look at #13.
				await s.ok("diff", { pr: 13 });
				const q = await ask(s);
				const r = await s.refused("reply", {
					...q,
					text: `[up](${foreign()})`,
				});
				expect(r.message).toContain(
					`${upper.slice(0, 7)} isn't a commit of acme/widget#12`,
				);
				await s.ok("reply", {
					...q,
					text: `[up](${code({ pr: 13, commit: upper, at: "up.ts:1" })})`,
				});
			});

			it.each([
				["a head a force-push took away", () => pushed(upper)],
				["GitHub forgot which commit one took away", () => pushed(null)],
				[
					"GitHub can't be asked",
					() => ({
						unavailable: { match: "PrHeads", times: "always" as const },
					}),
				],
			])(
				"goes through when it was the PR's, or may have been: %s",
				async (_, over) => {
					const s = await joined();
					await s.ok("diff", { pr: 13 });
					const q = await ask(s);
					scenario(over());
					await s.ok("reply", { ...q, text: `[up](${foreign()})` });
				},
			);

			it("viewed, says whose it is with the code, before a mark can start a patch set on it", async () => {
				const s = await joined();
				await s.ok("diff", { pr: 13 });
				const told = async (oid: string) =>
					((await api(`/review?head=${oid}`)) as ReviewView).commit;
				expect(await told(upper)).toEqual({
					oid: upper,
					of: false,
					older: false,
				});
				expect(await told(pr.head())).toMatchObject({ of: true, older: false });
				// Unknown is told as such, and asked again later: never kept as an answer.
				const other = commitOn(pr.mergeBase, { "z.ts": "z\n" });
				git("update-ref", "refs/pull/99/head", other);
				scenario({ unavailable: { match: "PrHeads", times: "always" } });
				expect(await told(other)).toMatchObject({ of: null, older: false });
			});
		});

		it("refuses what is no address even when its time is spent on others", async () => {
			const slow = [1, 2, 3, 4, 5].map(
				(n) => `[x](${code({ repo: "acme/api", pr: n })})`,
			);
			const bad = await badCodeLinks(
				[`${slow.join(" ")} [y](crb:code/x)`],
				{
					here: { owner: "acme", repo: "widget", number: 12 },
					clone: "/nowhere",
					head: X,
					patchsetHeads: async () => null,
					fileLines: async () => "missing",
					others: { headOf: async () => undefined },
				},
				0,
			);
			expect(bad).toEqual([
				{ link: "crb:code/x", why: "not a code link crb can open" },
			]);
		});

		it("checks a comment block's links, not code's", async () => {
			const s = await joined();
			const q = await ask(s);
			const bad = "[x](crb:code/bad)";
			expect(
				(
					await s.refused("reply", {
						...q,
						text: `Post:\n\n\`\`\`comment\nSee ${bad}\n\`\`\``,
					})
				).message,
			).toMatch(/crb:code\/bad/);
			// A bare address becomes GitHub's link there: checked too, its full stop left out.
			expect(
				(
					await s.refused("reply", {
						...q,
						text: `\`\`\`comment\nSee ${code({ at: "nope.ts:1" })}.\n\`\`\``,
					})
				).message,
			).toMatch(/there is no nope\.ts/);
			await s.ok("reply", {
				...q,
				text: `\`${bad}\` and\n\n\`\`\`md\n${bad}\n\`\`\``,
			});
		});

		it("checks a conversation it opens, a definition, the chapters' texts and the triage's", async () => {
			const s = await joined();
			await ask(s);
			const bad = "See [x](crb:code/bad).";
			const head = pr.head();
			const { base } = await s.ok("triage");
			const triage = (over: object) => ({
				head,
				base,
				summary: "s",
				dimensions: [dimension("blast-radius", 4)],
				value: [],
				safety: [],
				asks: [],
				recommendation: { path: "prepare", reason: "Large" },
				...over,
			});
			const evidence = { title: "T", details: bad, sources: [] };
			const files = [{ path: "a.txt", whole: true }];
			for (const [name, args] of [
				["open", { text: bad, code: { path: "a.txt", line: 2 } }],
				["define", { term: "Up", definition: bad }],
				[
					"set_chapters",
					{
						head,
						overview: bad,
						flow: [],
						chapters: [{ title: "A", intro: "i", files }],
					},
				],
				[
					"set_chapters",
					{
						head,
						overview: "o",
						flow: [],
						chapters: [{ title: "A", intro: bad, files }],
					},
				],
				["edit_chapter", { head, chapter: "overview", overview: bad }],
				["arrange_chapters", { head, chapters: [{ title: "B", intro: bad }] }],
				["set_triage", triage({ summary: bad })],
				[
					"set_triage",
					triage({
						dimensions: [{ ...dimension("blast-radius", 4), details: bad }],
						dryRun: true,
					}),
				],
				["set_triage", triage({ value: [evidence] })],
				["set_triage", triage({ safety: [evidence] })],
				["set_triage", triage({ asks: [{ text: bad }] })],
			] as const) {
				const r = await s.refused(name, args);
				expect(r.message, name).toMatch(/crb:code\/bad: not a code link/);
			}
			expect((await s.ok("glossary")).entries).toEqual([]);
			expect((await s.ok("chapters")).split).toBeNull();
			expect((await s.ok("triage")).analysis).toBeNull();
		});
	});

	describe("review's stack", () => {
		it("lists the PRs above and below, and says when it couldn't be read", async () => {
			const s = await joined();
			const facts = async () =>
				(await s.ok("review")).review as Record<string, unknown>;
			expect((await facts()).stack).toEqual({
				trunk: "main",
				below: [],
				above: [
					{
						number: 13,
						title: "On top",
						head: { branch: "two", commit: upper },
						base: "one",
						state: "open",
					},
				],
			});
			scenario({ failGraphql: "PrStack" });
			const failed = await facts();
			expect(failed.stack).toBeUndefined();
			expect(failed.stackError).toMatch(/Something went wrong/);
		});
	});

	describe("the comparison a link opens", () => {
		const get = (review: string, head: string) =>
			app.inject({
				url: `/api/r/${review}/review?head=${head}`,
				headers: { host },
			});

		it("an earlier commit of a merged PR is against the base GitHub recorded, never the branch that took it in", async () => {
			const last = commitOn(upper, { "more.ts": "more\n" });
			git("update-ref", "refs/pull/13/head", last);
			git("update-ref", "refs/heads/one", last);
			scenario({
				prs: {
					13: {
						view: prView({
							number: 13,
							url: "https://github.com/acme/widget/pull/13",
							state: "MERGED",
							headRefOid: last,
							headRefName: "two",
							baseRefName: "one",
							baseRefOid: pr.head(),
						}),
					},
				},
			});
			const merged = await registry.open({ pr: "acme/widget#13" });
			const res = await get(merged.id, upper);
			expect(res.statusCode, res.body).toBe(200);
			const v = res.json() as ReviewView;
			expect(v.files.map((f) => f.path)).toEqual(["up.ts"]);
			expect(v.mergeBase).toBe(pr.head());
		});

		it("the PR's own commit is known for it when the review was open before two pushes, the newest not in the clone yet", async () => {
			const open = await registry.open({ pr: "acme/widget#13" });
			const h1 = commitOn(upper, { "h1.ts": "one\n" });
			const h2 = commitOn(h1, { "h2.ts": "two\n" });
			git("update-ref", "refs/pull/13/head", h2);
			upper = h2;
			scenario();
			const res = await get(open.id, h1);
			expect(res.statusCode, res.body).toBe(200);
			expect((res.json() as ReviewView).commit).toEqual({
				oid: h1,
				of: true,
				older: true,
			});
		});

		it("a slow check answers pending with the code, then the PR's own once it is in", async () => {
			const open = await registry.open({ pr: "acme/widget#13" });
			const h1 = commitOn(upper, { "h1.ts": "one\n" });
			const h2 = commitOn(h1, { "h2.ts": "two\n" });
			git("update-ref", "refs/pull/13/head", h2);
			upper = h2;
			scenario({ hold: ["prHeads"] });
			const res = await get(open.id, h1);
			expect((res.json() as ReviewView).commit).toEqual({
				oid: h1,
				of: null,
				older: false,
				pending: true,
			});
			release(process.env.CRB_FAKE_GH as string, "prHeads");
			const later = await app.inject({
				url: `/api/r/${open.id}/commit?head=${h1}`,
				headers: { host },
			});
			expect(later.json()).toEqual({ oid: h1, of: true, older: true });
		});

		it("an answer that it isn't the PR's isn't kept for good: GitHub's list of heads can lag a push", async () => {
			const open = await registry.open({ pr: "acme/widget#12" });
			const lost = commitOn(pr.mergeBase, { "lost.ts": "x\n" });
			git("update-ref", "refs/pull/99/head", lost);
			const of = async () =>
				((await get(open.id, lost)).json() as ReviewView).commit?.of;
			expect(await of()).toBe(false);
			scenario({
				prs: {
					12: {
						view: prView({
							number: 12,
							headRefOid: pr.head(),
							baseRefName: "main",
						}),
						graphql: {
							timelineItems: [
								{
									__typename: "HeadRefForcePushedEvent",
									createdAt: "2026-01-01T00:00:00Z",
									beforeCommit: { oid: lost },
									afterCommit: { oid: pr.head() },
								},
							],
						},
					},
				},
			});
			const now = Date.now();
			const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
			try {
				expect(await of()).toBe(true);
			} finally {
				clock.mockRestore();
			}
		});

		it("a commit GitHub no longer has is said to be gone; one it can't be asked about is an error to retry", async () => {
			const gone = "0123456789".repeat(4);
			const res = await get(id, gone);
			expect(res.statusCode).toBe(404);
			expect(res.json()).toEqual({
				error: "This code is no longer available",
				code: "commit-gone",
			});
			scenario({ unavailable: { match: "CommitAt", times: "always" } });
			const down = await get(id, gone);
			expect(down.statusCode).toBeGreaterThanOrEqual(500);
			expect(down.json().code).toBeUndefined();
		});
	});

	it("a ref that waited on the first clone answers once it is in", async () => {
		scenario({ hold: ["clone"] });
		const s = await joined();
		let answered = false;
		const waiting = s
			.ok("ref", {
				repo: "acme/api",
				pr: 87,
				path: "up.ts",
				line: 1,
				expect: ["export const up = 1;"],
			})
			.finally(() => {
				answered = true;
			});
		await vi.waitFor(() => expect(isCloning("acme", "api")).toBe(true), {
			timeout: 20_000,
		});
		expect(answered).toBe(false);
		release(process.env.CRB_FAKE_GH as string, "clone");
		expect(addressOf((await waiting).link).repo).toBe("api");
	});
});
