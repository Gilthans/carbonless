import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../../test/fake-gh/atomic.mjs";
import {
	type FakeArtifacts,
	release,
	type Scenario,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import type {
	ArtifactSync,
	ArtifactsResponse,
} from "../../shared/artifacts.js";
import { buildApp } from "../app.js";
import { SessionRegistry } from "../registry.js";
import { RefStore } from "../review/refStore.js";
import {
	GithubArtifactPush,
	putArtifact,
	RETRY_FIRST_MS,
	syncStates,
} from "./push.js";
import { gitArtifactIo } from "./snapshot.js";
import { type ArtifactAuthor, ArtifactStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

type Items = FakeArtifacts["items"];

const md = (text: string) => new TextEncoder().encode(text);

describe("pushing review artifacts to the PR's GitHub artifacts (CAR-613)", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		app = await buildApp(registry, { accessKey: null });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
	});
	afterEach(async () => {
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const scenarioPath = () => process.env.CRB_FAKE_GH ?? "";
	const readScenario = () =>
		JSON.parse(readFileSync(scenarioPath(), "utf8")) as Scenario;
	const editScenario = (edit: (s: Scenario) => void) => {
		const s = readScenario();
		edit(s);
		writeFileAtomic(scenarioPath(), JSON.stringify(s, null, "\t"));
	};
	/** GitHub's artifacts on the PR now. */
	const onGithub = (): Items =>
		readScenario().prs["12"]?.artifacts?.items ?? [];
	const editGithub = (edit: (a: FakeArtifacts) => void) =>
		editScenario((s) => {
			const entry = s.prs["12"];
			if (!entry) throw new Error("no PR 12");
			entry.artifacts ??= { items: [] };
			edit(entry.artifacts);
		});
	const get = (path: string) =>
		app.inject({
			method: "GET",
			url: `/api/r/${id}${path}`,
			headers: { host },
		});
	const post = (path: string, payload: unknown) =>
		app.inject({
			method: "POST",
			url: `/api/r/${id}${path}`,
			headers: { host },
			payload: payload as object,
		});
	const session = () => registry.get(id);
	const repoOf = async () =>
		((await session()) as unknown as { repo: string }).repo;
	const list = async (): Promise<ArtifactsResponse> => {
		const res = await get("/artifacts");
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const idle = async () => (await session()).githubArtifactsIdle();
	/** The artifacts once every pull and push has ended. */
	const settled = async (): Promise<ArtifactsResponse> => {
		await list();
		await idle();
		return list();
	};
	const syncOf = (v: ArtifactsResponse, path: string) =>
		v.sync.find((s) => s.path === path);
	const attach = async (
		path: string,
		text: string,
		side: "head" | "base" = "head",
		by?: ArtifactAuthor,
	) =>
		(await session()).attachArtifact(
			{
				side,
				path,
				content: md(text),
				mediaType: path.endsWith(".json")
					? "application/json"
					: "text/markdown",
			},
			by,
		);
	const agent = {
		kind: "ai" as const,
		agent: { name: "fake-acp", version: "1.0.0", via: "mcp" as const },
	};
	/** An artifact of the viewer's made on GitHub by hand, with its versions' texts. */
	const handMade = (number: number, name: string, ...texts: string[]) =>
		editGithub((a) =>
			a.items.push({
				number,
				creator: "Octo_Cat",
				name,
				type: "generic",
				versions: texts.map((body, i) => ({
					commit_oid: null,
					body,
					actor: "Octo_Cat",
					created_at: `2026-12-15T10:0${i}:00Z`,
				})),
			}),
		);
	const toggle = async (path: string, on: boolean) => {
		const res = await post("/artifacts/sync", { path, on });
		expect(res.statusCode, res.body).toBe(200);
		return res.json() as ArtifactsResponse;
	};
	const refresh = async () => {
		expect((await post("/refresh", {})).statusCode).toBe(200);
		await idle();
	};
	const puts = () =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) => / -X PUT /.test(l));
	const bodies = (name: string) =>
		onGithub()
			.find((a) => a.name === name && !a.deleted)
			?.versions.map((v) => v.body) ?? [];
	const storeOf = async () => {
		const store = (await session()).artifactStore;
		if (!store) throw new Error("no store");
		return store;
	};

	it("is off by default; Markdown can sync, other types say why they can't", async () => {
		await attach("notes.md", "# Notes\n");
		await attach("data.json", "{}\n");
		const view = await settled();
		expect(syncOf(view, "notes.md")).toMatchObject({
			state: "off",
			name: null,
			number: null,
		});
		expect(syncOf(view, "data.json")).toMatchObject({
			state: "unsupported",
			reason: "Only Markdown and images sync to GitHub",
		});
		// Nothing written: the toggle is the explicit action.
		expect(puts()).toEqual([]);
		// Turning on what can't sync is refused, and writes nothing.
		const refused = await post("/artifacts/sync", {
			path: "data.json",
			on: true,
		});
		expect(refused.statusCode).toBe(400);
		expect(puts()).toEqual([]);
	});

	it("turning it on pushes once, as the viewer, with the head as the commit; the number is linked", async () => {
		await attach("perf/Perf Report.md", "# Perf\n\np95: 80 ms\n");
		await settled();
		const turned = await toggle("perf/Perf Report.md", true);
		// Never "in sync" before GitHub has said so.
		expect(syncOf(turned, "perf/Perf Report.md")?.state).toBe("pushing");
		const view = await settled();
		expect(syncOf(view, "perf/Perf Report.md")).toMatchObject({
			state: "ok",
			name: "perf - Perf Report.md",
			number: 1,
		});
		const [item] = onGithub();
		expect(item).toMatchObject({
			number: 1,
			creator: "Octo_Cat",
			name: "perf - Perf Report.md",
			type: "generic",
		});
		expect(item?.versions).toEqual([
			expect.objectContaining({
				body: "# Perf\n\np95: 80 ms\n",
				commit_oid: pr.head(),
				actor: "Octo_Cat",
			}),
		]);
		// One write, its name URL-encoded into the path, its body on stdin.
		expect(puts()).toEqual([
			expect.stringContaining(
				"api -X PUT repos/acme/widget/pulls/12/artifacts/perf%20-%20Perf%20Report.md -i",
			),
		]);
		// The link is the reviewer's, in their artifacts ref (another machine sees it).
		const links = await (await storeOf()).links();
		expect(links.paths.get("perf/Perf Report.md")).toEqual({
			on: true,
			name: "perf - Perf Report.md",
		});
		expect(links.numbers.get("perf - Perf Report.md")).toBe(1);
	});

	it("a new local version pushes on its own; a check with nothing new writes nothing", async () => {
		await attach("notes.md", "one\n");
		await toggle("notes.md", true);
		await settled();
		await attach("notes.md", "two\n");
		const view = await settled();
		expect(syncOf(view, "notes.md")?.state).toBe("ok");
		expect(bodies("notes.md")).toEqual(["one\n", "two\n"]);
		// A Refresh checks where it stands: GitHub has it, nothing is sent.
		await refresh();
		expect(puts()).toHaveLength(2);
		expect(bodies("notes.md")).toEqual(["one\n", "two\n"]);
	});

	it("saves in quick succession push the newest once, after the push under way (one at a time)", async () => {
		await attach("notes.md", "v1\n");
		editScenario((s) => {
			s.hold = [...(s.hold ?? []), "artifact-push"];
		});
		await toggle("notes.md", true);
		await vi.waitFor(() => expect(puts()).toHaveLength(1), { timeout: 10_000 });
		await attach("notes.md", "v2\n");
		await attach("notes.md", "v3\n");
		// Still the one push: the next waits for it.
		expect(syncOf(await list(), "notes.md")?.state).toBe("pushing");
		expect(puts()).toHaveLength(1);
		release(scenarioPath(), "artifact-push");
		await settled();
		expect(puts()).toHaveLength(2);
		expect(bodies("notes.md")).toEqual(["v1\n", "v3\n"]);
	});

	it("both sides sync: the base side as '<name> - base'", async () => {
		await attach("r.md", "head\n");
		await attach("r.md", "base\n", "base");
		await toggle("r.md", true);
		await settled();
		expect(bodies("r.md")).toEqual(["head\n"]);
		expect(bodies("r - base.md")).toEqual(["base\n"]);
		const links = await (await storeOf()).links();
		expect(links.numbers.get("r.md")).toBeTypeOf("number");
		expect(links.numbers.get("r - base.md")).toBeTypeOf("number");
	});

	it("two paths that map to one name get ' 2', kept across toggles", async () => {
		await attach("a/b.md", "slash\n");
		await attach("a - b.md", "dash\n");
		await toggle("a/b.md", true);
		await toggle("a - b.md", true);
		await settled();
		expect(bodies("a - b.md")).toEqual(["slash\n"]);
		expect(bodies("a - b 2.md")).toEqual(["dash\n"]);
		// Off and on again: the same name, the same GitHub artifact.
		await toggle("a - b.md", false);
		await attach("a - b.md", "dash 2\n");
		await settled();
		expect(bodies("a - b 2.md")).toEqual(["dash\n"]);
		await toggle("a - b.md", true);
		await settled();
		expect(bodies("a - b 2.md")).toEqual(["dash\n", "dash 2\n"]);
	});

	it("a sync turned on by another machine (its link arriving later) is checked here too, never 'pushing' for good", async () => {
		await attach("notes.md", "one\n");
		await settled();
		// The link arrives with the review data, after this session's first check.
		await (await storeOf()).setSync("notes.md", true, "notes.md");
		const seen = await list();
		expect(syncOf(seen, "notes.md")?.state).toBe("pushing");
		const view = await settled();
		expect(syncOf(view, "notes.md")?.state).toBe("ok");
		expect(bodies("notes.md")).toEqual(["one\n"]);
	});

	it("turning it off stops pushing and leaves GitHub's copy as it is", async () => {
		await attach("notes.md", "one\n");
		await toggle("notes.md", true);
		await settled();
		const off = await toggle("notes.md", false);
		expect(syncOf(off, "notes.md")?.state).toBe("off");
		await attach("notes.md", "two\n");
		await settled();
		expect(puts()).toHaveLength(1);
		expect(bodies("notes.md")).toEqual(["one\n"]);
		// Nothing deleted from here, ever.
		expect(pr.ghLog()).not.toMatch(/-X DELETE/);
	});

	it("own pushes never come back as imports; an unlinked artifact of the same login does", async () => {
		await attach("notes.md", "mine\n");
		await toggle("notes.md", true);
		await settled();
		const store = await storeOf();
		const versions = (await store.read()).length;
		// The pull reads GitHub again: our push is the link's GitHub side.
		await refresh();
		const view = await settled();
		expect(view.files.map((f) => f.artifact.path)).toEqual(["notes.md"]);
		expect(await store.read()).toHaveLength(versions);
		// One made on GitHub by hand, by the same login, is an import as today.
		editGithub((a) =>
			a.items.push({
				number: 9,
				creator: "Octo_Cat",
				name: "Hand made",
				type: "generic",
				versions: [
					{
						commit_oid: null,
						body: "by hand\n",
						actor: "Octo_Cat",
						created_at: "2026-12-15T10:00:00Z",
					},
				],
			}),
		);
		await refresh();
		const after = await settled();
		expect(after.files.map((f) => f.artifact.path).sort()).toEqual([
			"github/Octo_Cat/Hand made.md",
			"notes.md",
		]);
		// An import has no toggle of its own here: GitHub's, always on.
		expect(syncOf(after, "github/Octo_Cat/Hand made.md")).toBeUndefined();
	});

	it("an artifact another machine of ours pushed before the link arrived is recognised by name, linked, never imported twice", async () => {
		// Another machine pushed it (GitHub has it, ours by name).
		editGithub((a) =>
			a.items.push({
				number: 4,
				creator: "Octo_Cat",
				name: "notes.md",
				type: "generic",
				versions: [
					{
						commit_oid: null,
						body: "same\n",
						actor: "Octo_Cat",
						created_at: "2026-12-15T10:00:00Z",
					},
				],
			}),
		);
		await attach("notes.md", "same\n");
		await toggle("notes.md", true);
		const view = await settled();
		// Same text there: nothing to send, and the number is learned.
		expect(puts()).toEqual([]);
		expect(syncOf(view, "notes.md")).toMatchObject({ state: "ok", number: 4 });
		expect(view.files.map((f) => f.artifact.path)).toEqual(["notes.md"]);
	});

	it("an import made before the link was known is not shown beside its file", async () => {
		// This machine imported it (the other one had pushed it), then the
		// other machine's link record arrived.
		editGithub((a) =>
			a.items.push({
				number: 4,
				creator: "Octo_Cat",
				name: "notes.md",
				type: "generic",
				versions: [
					{
						commit_oid: null,
						body: "mine\n",
						actor: "Octo_Cat",
						created_at: "2026-12-15T10:00:00Z",
					},
				],
			}),
		);
		const imported = await settled();
		expect(imported.files.map((f) => f.artifact.path)).toEqual([
			"github/Octo_Cat/notes.md.md",
		]);
		await attach("notes.md", "mine\n");
		const store = await storeOf();
		await store.setSync("notes.md", true, "notes.md");
		await store.link("notes.md", 4);
		const view = await settled();
		expect(view.files.map((f) => f.artifact.path)).toEqual(["notes.md"]);
	});

	it("GitHub holding a newer version than ours (another server, an edit there) is not overwritten by an older one", async () => {
		// Server B of the same reviewer: its own copy of the ref (another
		// review's ref stands in for another machine's clone), version "b".
		const other = new ArtifactStore(
			new RefStore(await repoOf()),
			"01jzzzzzzzzzzzzzzzzzzzzzzz",
			"octo-cat",
		);
		await other.attach({
			commit: pr.head(),
			side: "head",
			path: "notes.md",
			content: md("b\n"),
			mediaType: "text/markdown",
		});
		await other.setSync("notes.md", true, "notes.md");
		// Server A pushes "a", written after B's: GitHub's newest.
		await attach("notes.md", "a\n");
		await toggle("notes.md", true);
		await settled();
		expect(bodies("notes.md")).toEqual(["a\n"]);
		// B checks: GitHub has a newer version than B's newest; B sends nothing.
		const controller = new AbortController();
		const repo = await repoOf();
		const b = new GithubArtifactPush({
			ref: { owner: "acme", repo: "widget", number: 12 },
			store: other,
			viewer: "octo-cat",
			head: () => pr.head(),
			blob: (oid) => gitArtifactIo(repo).read(oid),
			signal: controller.signal,
		});
		b.changed("notes.md");
		await b.idle();
		// GitHub's text is none of B's (A's version hasn't reached B):
		// "changed", never overwritten, never said to be in sync.
		expect(b.stateOf("notes.md")).toEqual({ state: "changed" });
		expect(puts()).toHaveLength(1);
		expect(bodies("notes.md")).toEqual(["a\n"]);
		// And B learned the number: its link points at the same artifact.
		expect((await other.links()).numbers.get("notes.md")).toBe(1);
		controller.abort();
	});

	it("two servers pushing the same new version at once: the window that remains (both post it), then they converge", async () => {
		await attach("notes.md", "ours\n");
		editScenario((s) => {
			s.hold = [...(s.hold ?? []), "artifact-push"];
		});
		await toggle("notes.md", true);
		// Our PUT is out (it read GitHub before: nothing there).
		await vi.waitFor(() => expect(puts()).toHaveLength(1), { timeout: 10_000 });
		// Meanwhile another server of ours, which read the same, posts the
		// same text: GitHub has no conditional write to stop either.
		editGithub((a) =>
			a.items.push({
				number: 1,
				creator: "Octo_Cat",
				name: "notes.md",
				type: "generic",
				versions: [
					{
						commit_oid: null,
						body: "ours\n",
						actor: "Octo_Cat",
						created_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
					},
				],
			}),
		);
		release(scenarioPath(), "artifact-push");
		await settled();
		// The known window: the same text twice (narrowed, not closed).
		expect(bodies("notes.md")).toEqual(["ours\n", "ours\n"]);
		// Converged: GitHub's newest is ours, a check sends nothing more.
		await refresh();
		expect(puts()).toHaveLength(1);
		expect(syncOf(await list(), "notes.md")?.state).toBe("ok");
	});

	it("an agent's version of a synced path is never pushed: only what the reviewer attaches", async () => {
		await attach("notes.md", "mine\n");
		await toggle("notes.md", true);
		await settled();
		await attach("notes.md", "the agent's, maybe private\n", "head", agent);
		const view = await settled();
		expect(bodies("notes.md")).toEqual(["mine\n"]);
		expect(puts()).toHaveLength(1);
		// Said on the toggle; a check doesn't send it either.
		expect(syncOf(view, "notes.md")).toMatchObject({
			state: "ok",
			agentNewer: true,
		});
		await refresh();
		expect(puts()).toHaveLength(1);
		// The reviewer's next version goes, theirs only.
		await attach("notes.md", "mine again\n");
		await settled();
		expect(bodies("notes.md")).toEqual(["mine\n", "mine again\n"]);
	});

	it("a file only the agent attached can't be turned on, and says why", async () => {
		await attach("agent.md", "by the agent\n", "head", agent);
		const view = await settled();
		expect(syncOf(view, "agent.md")).toMatchObject({
			state: "unsupported",
			reason: "Only files you attach sync, not your agent's",
		});
		const refused = await post("/artifacts/sync", {
			path: "agent.md",
			on: true,
		});
		expect(refused.statusCode).toBe(400);
		expect(puts()).toEqual([]);
	});

	it("an edit made on GitHub isn't overwritten nor hidden: 'changed', imported, until the reviewer's next version", async () => {
		await attach("notes.md", "mine\n");
		await toggle("notes.md", true);
		await settled();
		// The reviewer edits it on GitHub, later than their version.
		editGithub((a) => {
			const item = a.items.find((x) => x.name === "notes.md");
			item?.versions.push({
				commit_oid: null,
				body: "edited on GitHub\n",
				actor: "Octo_Cat",
				created_at: "2099-01-01T00:00:00Z",
			});
		});
		await refresh();
		const view = await settled();
		expect(syncOf(view, "notes.md")?.state).toBe("changed");
		expect(puts()).toHaveLength(1);
		// GitHub's text is in crb, as an import: never hidden.
		expect(view.files.map((f) => f.artifact.path).sort()).toEqual([
			"github/Octo_Cat/notes.md.md",
			"notes.md",
		]);
		const store = await storeOf();
		const io = gitArtifactIo(await repoOf());
		const texts = await Promise.all(
			(await store.read())
				.filter((v) => v.origin)
				.map(async (v) => new TextDecoder().decode(await io.read(v.blob))),
		);
		// Only the edit: the reviewer's own push never comes back.
		expect(texts).toEqual(["edited on GitHub\n"]);
		// The reviewer attaches a newer one: it goes, in sync again.
		await attach("notes.md", "mine, newer\n");
		const after = await settled();
		expect(syncOf(after, "notes.md")?.state).toBe("ok");
		expect(bodies("notes.md")).toEqual([
			"mine\n",
			"edited on GitHub\n",
			"mine, newer\n",
		]);
	});

	it("turning on beside a same-name artifact of the viewer's not imported yet: another name, theirs untouched and imported", async () => {
		await attach("notes.md", "mine\n");
		await settled();
		// Made by hand on GitHub after this session's pull.
		handMade(5, "notes.md", "by hand\n");
		await toggle("notes.md", true);
		const view = await settled();
		expect(syncOf(view, "notes.md")).toMatchObject({
			state: "ok",
			name: "notes 2.md",
		});
		expect(bodies("notes.md")).toEqual(["by hand\n"]);
		expect(bodies("notes 2.md")).toEqual(["mine\n"]);
		await refresh();
		const after = await settled();
		expect(after.files.map((f) => f.artifact.path).sort()).toEqual([
			"github/Octo_Cat/notes.md.md",
			"notes.md",
		]);
	});

	it("turning off while a push reads GitHub: the write never goes out", async () => {
		await attach("notes.md", "one\n");
		await toggle("notes.md", true);
		await settled();
		// Off, a new version (not sent), then on again: its name is kept,
		// so the toggle reads nothing; the push then reads the artifact's
		// versions (held) before it would write.
		await toggle("notes.md", false);
		await attach("notes.md", "two\n");
		await settled();
		editScenario((s) => {
			s.hold = [...(s.hold ?? []), "artifacts"];
		});
		const reads = () =>
			pr
				.ghLog()
				.split("\n")
				.filter((l) => /pulls\/12\/artifacts\/1\?per_page=1 /.test(l)).length;
		const before = reads();
		await toggle("notes.md", true);
		await vi.waitFor(() => expect(reads()).toBeGreaterThan(before), {
			timeout: 10_000,
		});
		await toggle("notes.md", false);
		release(scenarioPath(), "artifacts");
		await settled();
		expect(puts()).toHaveLength(1);
		expect(bodies("notes.md")).toEqual(["one\n"]);
	});

	it("a 403 on GitHub's reads proves nothing: tried again later, never 'Deleted on GitHub'", async () => {
		await attach("notes.md", "one\n");
		await toggle("notes.md", true);
		await settled();
		editGithub((a) => {
			a.unavailable = 403;
		});
		await refresh();
		const view = await settled();
		expect(syncOf(view, "notes.md")).toMatchObject({
			state: "failed",
			reason: "GitHub is unavailable; tried again later",
			retrying: true,
		});
		expect(puts()).toHaveLength(1);
	});

	it("finds the viewer's artifact past the list's first page", async () => {
		editGithub((a) => {
			for (let n = 1; n <= 150; n++) {
				const ours = n === 140;
				a.items.push({
					number: n,
					creator: ours ? "Octo_Cat" : "perf-bot",
					name: ours ? "notes.md" : `bot ${n}`,
					type: "generic",
					versions: [
						{
							commit_oid: null,
							body: ours ? "same\n" : "x\n",
							actor: ours ? "Octo_Cat" : "perf-bot",
							created_at: "2026-12-15T10:00:00Z",
						},
					],
				});
			}
		});
		await attach("notes.md", "same\n");
		// Linked by another machine (by name only): the number is found here.
		await (await storeOf()).setSync("notes.md", true, "notes.md");
		await refresh();
		const view = await settled();
		expect(syncOf(view, "notes.md")).toMatchObject({
			state: "ok",
			number: 140,
		});
		expect(puts()).toEqual([]);
	});

	it("a 404 says 'no write access', quietly, and is not retried in a loop", async () => {
		editGithub((a) => {
			a.writeDenied = true;
		});
		await attach("notes.md", "one\n");
		await toggle("notes.md", true);
		const view = await settled();
		expect(syncOf(view, "notes.md")).toMatchObject({
			state: "failed",
			reason: "No write access to the PR's artifacts",
			retrying: false,
		});
		// The local version is untouched, the review is fine.
		expect((await (await storeOf()).read()).map((v) => v.path)).toEqual([
			"notes.md",
		]);
		expect(view.github.state).toBe("ok");
		// A Refresh doesn't try again; a new version does, once.
		await refresh();
		expect(puts()).toHaveLength(1);
		await attach("notes.md", "two\n");
		await settled();
		expect(puts()).toHaveLength(2);
	});

	it("a refusal (422) is said with GitHub's reason and not sent again as it is", async () => {
		editScenario((s) => {
			s.failNext = {
				op: "artifact-push",
				status: 422,
				message: "body exceeds the size limit",
			};
		});
		await attach("notes.md", "one\n");
		await toggle("notes.md", true);
		const view = await settled();
		expect(syncOf(view, "notes.md")).toMatchObject({
			state: "failed",
			retrying: false,
		});
		expect((syncOf(view, "notes.md") as { reason: string }).reason).toMatch(
			/^GitHub refused it: /,
		);
	});

	it("the fake gh refuses a name GitHub refuses (422), so no test passes on one", async () => {
		const [owner = "", repo = ""] = pr.arg.split("#")[0]?.split("/") ?? [];
		const ref = { owner, repo, number: 12 };
		for (const name of [
			"a (2).md",
			"a - (base).md",
			"-a.md",
			"a.md-",
			"🚀.md",
		]) {
			const put = await putArtifact(ref, name, "x\n", "0".repeat(40));
			expect(put.kind, name).toBe("refused");
		}
		const ok = await putArtifact(ref, "a 2 - base.md", "x\n", "0".repeat(40));
		expect(ok.kind).toBe("ok");
		expect(onGithub().map((a) => a.name)).toEqual(["a 2 - base.md"]);
	});

	it("a hostile name and body reach GitHub as data: the name URL-encoded, the body exact JSON", async () => {
		const path = `x$(touch pwned)/a;b "c" & 'd'.md`;
		const body = `$(rm -rf ~) \`id\` "quoted" \\ {"type":"embedded_html"}\n<script>1</script>\n`;
		await attach(path, body);
		await toggle(path, true);
		const view = await settled();
		const sync = syncOf(view, path) as ArtifactSync;
		expect(sync.state).toBe("ok");
		expect(sync.name).toBe("x touch pwned - a b c d.md");
		const [item] = onGithub();
		expect(item?.name).toBe(sync.name);
		expect(item?.type).toBe("generic");
		expect(item?.versions.map((v) => v.body)).toEqual([body]);
		expect(puts()[0]).toContain(
			`artifacts/${encodeURIComponent(sync.name ?? "")} -i`,
		);
	});

	describe("retries (the push on its own, a fake clock)", () => {
		/** A push with its timers captured: `fire` runs the next, `waits` says each one's length. */
		const pushWith = async () => {
			const store = await storeOf();
			const repo = await repoOf();
			const timers: { run: () => void; ms: number }[] = [];
			const controller = new AbortController();
			const push = new GithubArtifactPush({
				ref: { owner: "acme", repo: "widget", number: 12 },
				store,
				viewer: "octo-cat",
				head: () => pr.head(),
				blob: (oid) => gitArtifactIo(repo).read(oid),
				signal: controller.signal,
				later: (run, ms) => {
					const t = { run, ms };
					timers.push(t);
					return () => {
						const i = timers.indexOf(t);
						if (i >= 0) timers.splice(i, 1);
					};
				},
			});
			const fire = async () => {
				const t = timers.shift();
				if (!t) throw new Error("no retry waiting");
				t.run();
				await push.idle();
			};
			return { push, store, timers, fire, stop: () => controller.abort() };
		};
		/** Attaches with the store (no session push), turned on. */
		const synced = async (store: ArtifactStore, text: string) => {
			await store.attach({
				commit: pr.head(),
				side: "head",
				path: "notes.md",
				content: md(text),
				mediaType: "text/markdown",
			});
			await store.setSync("notes.md", true, "notes.md");
		};

		it("a 5xx is tried again later, with a backoff, and lands once", async () => {
			const { push, store, timers, fire, stop } = await pushWith();
			await synced(store, "one\n");
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 502, times: 2 };
			});
			push.changed("notes.md");
			await push.idle();
			expect(push.stateOf("notes.md")).toEqual({
				state: "failed",
				reason: "GitHub is unavailable; tried again later",
				retrying: true,
			});
			expect(timers.map((t) => t.ms)).toEqual([RETRY_FIRST_MS]);
			await fire();
			expect(timers.map((t) => t.ms)).toEqual([RETRY_FIRST_MS * 2]);
			await fire();
			expect(push.stateOf("notes.md")).toEqual({ state: "ok" });
			expect(timers).toEqual([]);
			expect(bodies("notes.md")).toEqual(["one\n"]);
			expect(puts()).toHaveLength(3);
			stop();
		});

		it("a lost answer (the write landed, a 502 came back) is read back, never posted twice", async () => {
			const { push, store, timers, stop } = await pushWith();
			await synced(store, "one\n");
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 502, afterWrite: true };
			});
			push.changed("notes.md");
			await push.idle();
			expect(push.stateOf("notes.md")).toEqual({ state: "ok" });
			expect(timers).toEqual([]);
			expect(puts()).toHaveLength(1);
			expect(bodies("notes.md")).toEqual(["one\n"]);
			expect((await store.links()).numbers.get("notes.md")).toBe(1);
			stop();
		});

		it("a retry after a write that landed late reads first and sends nothing", async () => {
			const { push, store, fire, stop } = await pushWith();
			await synced(store, "one\n");
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 503 };
			});
			push.changed("notes.md");
			await push.idle();
			expect(push.stateOf("notes.md")).toMatchObject({ retrying: true });
			// GitHub stored it after all (a large write's 503, the spike).
			editGithub((a) =>
				a.items.push({
					number: 1,
					creator: "Octo_Cat",
					name: "notes.md",
					type: "generic",
					versions: [
						{
							commit_oid: null,
							body: "one\n",
							actor: "Octo_Cat",
							created_at: "2026-12-15T10:00:00Z",
						},
					],
				}),
			);
			await fire();
			expect(push.stateOf("notes.md")).toEqual({ state: "ok" });
			expect(puts()).toHaveLength(1);
			expect(bodies("notes.md")).toEqual(["one\n"]);
			stop();
		});

		it("a 408 is tried again later, like a 5xx", async () => {
			const { push, store, timers, fire, stop } = await pushWith();
			await synced(store, "one\n");
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 408 };
			});
			push.changed("notes.md");
			await push.idle();
			expect(push.stateOf("notes.md")).toMatchObject({ retrying: true });
			expect(timers).toHaveLength(1);
			await fire();
			expect(push.stateOf("notes.md")).toEqual({ state: "ok" });
			stop();
		});

		it("a version denied (404) isn't sent again by another session's start; a new version is", async () => {
			const first = await pushWith();
			await synced(first.store, "one\n");
			editGithub((a) => {
				a.writeDenied = true;
			});
			first.push.changed("notes.md");
			await first.push.idle();
			expect(puts()).toHaveLength(1);
			first.stop();
			// The review's session starts again (same process): its first check.
			const second = await pushWith();
			await second.push.start();
			await second.push.idle();
			expect(puts()).toHaveLength(1);
			expect(second.push.stateOf("notes.md")).toMatchObject({
				state: "failed",
				reason: "No write access to the PR's artifacts",
			});
			// A new version is tried, once.
			await synced(second.store, "two\n");
			second.push.changed("notes.md");
			await second.push.idle();
			expect(puts()).toHaveLength(2);
			second.stop();
		});

		/** gh signed in as `login` from now on (`gh auth switch`). */
		const signIn = (login: string) =>
			editScenario((s) => {
				s.user = { ...s.user, login };
			});
		const otherAccount = {
			state: "failed",
			reason: "gh is signed in as another account",
			retrying: false,
		};

		it("gh signed in as another account when a retry fires: nothing written, nothing held; back again, a Refresh pushes it", async () => {
			const { push, store, timers, fire, stop } = await pushWith();
			await synced(store, "one\n");
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 502 };
			});
			await push.start();
			await push.idle();
			expect(push.pending).toBe(true);
			const sent = puts().length;
			signIn("Octo-Cat-Work");
			await fire();
			expect(puts()).toHaveLength(sent);
			expect(bodies("notes.md")).toEqual([]);
			expect(push.stateOf("notes.md")).toEqual(otherAccount);
			expect(push.pending).toBe(false);
			expect(timers).toHaveLength(0);
			// Still the other account: a Refresh writes nothing either.
			await push.check();
			await push.idle();
			expect(puts()).toHaveLength(sent);
			signIn("Octo_Cat");
			await push.check();
			await push.idle();
			expect(bodies("notes.md")).toEqual(["one\n"]);
			expect(push.stateOf("notes.md")).toEqual({ state: "ok" });
			stop();
		});

		it("another account that can't even read the artifacts: said as that, not 'no write access', and tried again", async () => {
			const { push, store, stop } = await pushWith();
			await synced(store, "one\n");
			signIn("someone-else");
			editGithub((a) => {
				a.unavailable = 404;
			});
			await push.start();
			await push.idle();
			expect(push.stateOf("notes.md")).toEqual(otherAccount);
			expect(push.pending).toBe(false);
			expect(puts()).toEqual([]);
			signIn("Octo_Cat");
			editGithub((a) => {
				delete a.unavailable;
			});
			await push.check();
			await push.idle();
			expect(bodies("notes.md")).toEqual(["one\n"]);
			stop();
		});

		it("turned off elsewhere while a retry waits: nothing is pending after it", async () => {
			const { push, store, timers, fire, stop } = await pushWith();
			await synced(store, "one\n");
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 502 };
			});
			await push.start();
			await push.idle();
			expect(push.pending).toBe(true);
			// Another machine of the reviewer's: the link alone changes.
			await store.setSync("notes.md", false, "notes.md");
			await fire();
			expect(timers).toHaveLength(0);
			expect(push.pending).toBe(false);
			stop();
		});

		it("a 404 schedules nothing; turning off cancels a retry", async () => {
			const { push, store, timers, stop } = await pushWith();
			await synced(store, "one\n");
			editGithub((a) => {
				a.writeDenied = true;
			});
			push.changed("notes.md");
			await push.idle();
			expect(push.stateOf("notes.md")).toMatchObject({
				state: "failed",
				retrying: false,
			});
			expect(timers).toEqual([]);
			editGithub((a) => {
				a.writeDenied = false;
			});
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 500 };
			});
			push.changed("notes.md");
			await push.idle();
			expect(timers).toHaveLength(1);
			push.forget("notes.md");
			expect(timers).toEqual([]);
			stop();
		});

		it("an import from GitHub, or a path not turned on, never pushes", async () => {
			const { push, store, stop } = await pushWith();
			await store.attach({
				commit: pr.head(),
				side: "head",
				path: "notes.md",
				content: md("x\n"),
				mediaType: "text/markdown",
			});
			push.changed("notes.md");
			push.changed("github/perf-bot/Perf.md");
			await push.idle();
			expect(puts()).toEqual([]);
			stop();
		});
	});

	it("syncStates: only the viewer's own files, never an import's or another reviewer's", () => {
		const v = (over: object) => ({
			id: "x",
			attacher: "human",
			reviewer: "octo-cat",
			commit: "a".repeat(40),
			side: "head" as const,
			path: "a.md",
			blob: "b".repeat(40),
			mediaType: "text/markdown",
			size: 1,
			at: "2026-12-15T10:00:00.000Z",
			shared: false,
			...over,
		});
		const file = (version: ReturnType<typeof v>) =>
			({
				artifact: {
					path: version.path,
					before: null,
					after: version,
					row: null,
				},
			}) as never;
		const states = syncStates(
			[
				file(v({})),
				file(v({ path: "theirs.md", reviewer: "someone" })),
				file(
					v({
						path: "github/x/y.md",
						attacher: "auto",
						origin: { number: 1 },
					}),
				),
			],
			"octo-cat",
			{
				paths: new Map(),
				numbers: new Map(),
				names: new Set(),
				assets: new Map(),
			},
			{ stateOf: () => ({ state: "ok" }), notice: () => {} },
		);
		expect(states).toEqual([
			{ path: "a.md", name: null, number: null, state: "off" },
		]);
	});

	it("syncStates: a file shown only in the since view (principle 9) has its toggle too", () => {
		const version = {
			id: "x",
			attacher: "human",
			reviewer: "octo-cat",
			commit: "a".repeat(40),
			side: "head" as const,
			path: "since.md",
			blob: "b".repeat(40),
			mediaType: "text/markdown",
			size: 1,
			at: "2026-12-15T10:00:00.000Z",
			shared: false,
		};
		const states = syncStates(
			[
				{
					artifact: {
						path: "since.md",
						before: null,
						after: null,
						row: null,
						since: { old: null, new: { versions: [version] } },
					},
				} as never,
			],
			"octo-cat",
			{
				paths: new Map([["since.md", { on: true, name: "since.md" }]]),
				numbers: new Map([["since.md", 3]]),
				names: new Set(["since.md"]),
				assets: new Map(),
			},
			{ stateOf: () => ({ state: "ok" }), notice: () => {} },
		);
		expect(states).toEqual([
			{ path: "since.md", name: "since.md", number: 3, state: "ok" },
		]);
	});
});
