import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileAtomic } from "../../../test/fake-gh/atomic.mjs";
import {
	type FakeArtifacts,
	prView,
	type Scenario,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import {
	ARTIFACT_LIMITS,
	type ArtifactsResponse,
	githubArtifactPath,
	isArtifactOrigin,
	isSafeLabel,
} from "../../shared/artifacts.js";
import type { ReviewView } from "../../shared/types.js";
import { buildApp } from "../app.js";
import { SessionRegistry } from "../registry.js";
import { RefStore } from "../review/refStore.js";
import { ArtifactStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

type Items = FakeArtifacts["items"];
type Item = Items[number];

/** Sets one of ARTIFACT_LIMITS for a test; the returned function puts it back. */
const limit = (key: "importTotal" | "importPins", value: number) => {
	const limits = ARTIFACT_LIMITS as unknown as Record<string, number>;
	const was = limits[key] as number;
	limits[key] = value;
	return () => {
		limits[key] = was;
	};
};

const version = (
	body: string,
	over: Partial<Item["versions"][number]> = {},
): Item["versions"][number] => ({
	commit_oid: null,
	body,
	actor: "perf-bot",
	created_at: "2026-12-15T10:00:00Z",
	...over,
});

const report = (over: Partial<Item> = {}): Item => ({
	number: 1,
	creator: "perf-bot",
	name: "Perf Report",
	type: "generic",
	versions: [version("# Perf\n\np95: 80 ms\nrps: 900\n")],
	...over,
});

describe("GitHub's PR artifacts, pulled into the review (CAR-575)", () => {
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

	/** GitHub's artifacts for the PR from now on (every read sees them). */
	const onGithub = (artifacts: FakeArtifacts | undefined) => {
		const path = process.env.CRB_FAKE_GH ?? "";
		const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
		const entry = s.prs["12"];
		if (!entry) throw new Error("no PR 12");
		if (artifacts) entry.artifacts = artifacts;
		else delete entry.artifacts;
		writeFileAtomic(path, JSON.stringify(s, null, "\t"));
	};
	/** A change to GitHub's artifacts, in place. */
	const editGithub = (edit: (items: Items) => void) => {
		const path = process.env.CRB_FAKE_GH ?? "";
		const s = JSON.parse(readFileSync(path, "utf8")) as Scenario;
		const art = s.prs["12"]?.artifacts;
		if (!art) throw new Error("no artifacts");
		edit(art.items);
		writeFileAtomic(path, JSON.stringify(s, null, "\t"));
	};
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
	/** The artifacts as the page asks for them (this starts the first pull). */
	const list = async (): Promise<ArtifactsResponse> => {
		const res = await get("/artifacts");
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	/** Waits for the pull to end, then reads the artifacts. */
	const pulled = async (): Promise<ArtifactsResponse> => {
		await list();
		await (await session()).githubArtifactsIdle();
		return list();
	};
	/** A Refresh: the server reads GitHub's artifacts again at once. */
	const refreshed = async (): Promise<ArtifactsResponse> => {
		await list();
		await (await session()).githubArtifactsIdle();
		expect((await post("/refresh", {})).statusCode).toBe(200);
		await (await session()).githubArtifactsIdle();
		return list();
	};
	const paths = (v: ArtifactsResponse) => v.files.map((f) => f.artifact.path);
	const ghLog = () => pr.ghLog().split("\n");
	const artifactCalls = (kind: "list" | "one") =>
		ghLog().filter((l) =>
			kind === "list"
				? /pulls\/12\/artifacts\?commit_oid=all/.test(l)
				: /pulls\/12\/artifacts\/\d+/.test(l),
		);

	it("imports GitHub's artifacts on their own, unreviewed and counted, with where they came from", async () => {
		onGithub({
			items: [
				report(),
				report({
					number: 2,
					creator: "github-actions[bot]",
					name: "Visual Diff",
					type: "embedded_html",
					versions: [
						version("<html><script>alert(1)</script><p>diff</p></html>\n", {
							actor: "github-actions[bot]",
						}),
					],
				}),
			],
		});
		// The first answer is "under way", never "none".
		const first = await list();
		expect(first.github.state).toBe("pending");
		expect(first.github.busy).toBe(true);
		const view = await pulled();
		expect(view.github).toMatchObject({
			state: "ok",
			busy: false,
			error: null,
			skipped: [],
		});
		// The PR's page: an artifact's link is built under it (its number).
		expect(view.github.url).toMatch(/\/pull\/12$/);
		expect(paths(view).sort()).toEqual([
			"github/github-actions[bot]/Visual Diff.html",
			"github/perf-bot/Perf Report.md",
		]);
		// Unreviewed, counted: the lines of both files.
		expect(view.progress.lines.total).toBe(4 + 1);
		expect(view.progress.lines.reviewed).toBe(0);
		const md = view.files.find((f) => f.artifact.path.endsWith(".md"));
		expect(md?.artifact.after).toMatchObject({
			side: "head",
			commit: pr.head(),
			mediaType: "text/markdown",
			attacher: "auto",
			shared: true,
			origin: {
				source: "github",
				number: 1,
				creator: "perf-bot",
				version: 1,
				actor: "perf-bot",
				name: "Perf Report",
				type: "generic",
				commit: null,
			},
		});
		// HTML is text: stored as plain text, never as something that renders.
		const html = view.files.find((f) => f.artifact.path.endsWith(".html"));
		expect(html?.artifact.after?.mediaType).toBe("text/plain");
		// Read-only reads, and only reads.
		expect(ghLog().filter((l) => /-X (POST|PUT|PATCH|DELETE)/.test(l))).toEqual(
			[],
		);
	});

	it("a pull again changes nothing and a 304 costs no per-artifact reads", async () => {
		onGithub({ items: [report()] });
		const one = await pulled();
		const repo = await repoOf();
		const store = new ArtifactStore(new RefStore(repo), id, one.attacher);
		const before = await store.read();
		expect(before).toHaveLength(1);
		const listsBefore = artifactCalls("list").length;
		const onesBefore = artifactCalls("one").length;
		// A Refresh reads again: GitHub answers 304 to the stored ETag.
		const two = await refreshed();
		expect(artifactCalls("list").length).toBe(listsBefore + 1);
		expect(artifactCalls("one").length).toBe(onesBefore);
		expect(await store.read()).toEqual(before);
		expect(two.github.state).toBe("ok");
		expect(two.files).toHaveLength(1);
	});

	it("never adds a version twice, even when the answers change but the versions don't", async () => {
		onGithub({ items: [report()] });
		const one = await pulled();
		const store = new ArtifactStore(
			new RefStore(await repoOf()),
			id,
			one.attacher,
		);
		// The list changes (another artifact), so the ETag does; the first
		// artifact's versions are the same.
		editGithub((items) =>
			items.push(
				report({ number: 2, name: "Second", versions: [version("x\n")] }),
			),
		);
		await refreshed();
		await refreshed();
		const versions = await store.read();
		expect(
			versions.map((v) => `${v.origin?.number}:${v.origin?.version}`).sort(),
		).toEqual(["1:1", "2:1"]);
	});

	it("a new version on GitHub shows up, and a mark on the old one carries as inconclusive, never reviewed", async () => {
		onGithub({ items: [report()] });
		const one = await pulled();
		// The reviewer ticks every line of version 1.
		const f = one.files[0];
		const changes = (f?.clusters ?? []).map((c) => ({
			key: c.key,
			state: "reviewed" as const,
		}));
		expect(changes.length).toBeGreaterThan(0);
		const marked = await post("/artifacts/states", {
			revision: one.revision,
			changes,
		});
		expect(marked.statusCode, marked.body).toBe(200);
		expect((marked.json() as ArtifactsResponse).progress.lines.reviewed).toBe(
			4,
		);
		// GitHub: a second version, new text.
		editGithub((items) => {
			items[0]?.versions.push(
				version("# Perf\n\np95: 70 ms\nrps: 900\n", {
					created_at: "2026-12-15T11:00:00Z",
				}),
			);
		});
		const two = await refreshed();
		const file = two.files[0];
		expect(file?.artifact.after?.origin?.version).toBe(2);
		// Both versions are in the picker.
		expect(
			file?.artifact.row?.after?.versions.map((v) => v.origin?.version),
		).toEqual([2, 1]);
		// Carried: not "reviewed", never complete.
		expect(two.progress.lines.reviewed).toBeLessThan(two.progress.lines.total);
		expect(two.progress.lines.total).toBe(4);
		expect(two.files[0]?.artifact.before).toBeNull();
	});

	it("a delete on GitHub leaves 'Removed on GitHub': our copy and its marks stay", async () => {
		onGithub({ items: [report()] });
		const one = await pulled();
		const changes = (one.files[0]?.clusters ?? []).map((c) => ({
			key: c.key,
			state: "reviewed" as const,
		}));
		await post("/artifacts/states", { revision: one.revision, changes });
		editGithub((items) => {
			const item = items[0];
			if (item) item.deleted = true;
		});
		const view = await refreshed();
		expect(paths(view)).toEqual(["github/perf-bot/Perf Report.md"]);
		expect(view.files[0]?.artifact.after?.origin).toMatchObject({
			number: 1,
			removed: true,
		});
		// The marks are what they were.
		expect(view.progress.lines.reviewed).toBe(4);
		expect(view.progress.lines.total).toBe(4);
	});

	it.each([404, 403] as const)(
		"preview not available (%d) is none, not an error, and is not asked again soon",
		async (status) => {
			onGithub({ unavailable: status, items: [report()] });
			const view = await pulled();
			expect(view.github).toMatchObject({
				state: "unavailable",
				busy: false,
				error: null,
			});
			expect(view.files).toEqual([]);
			// Quiet: a plain read does not ask again.
			const asked = artifactCalls("list").length;
			await pulled();
			expect(artifactCalls("list").length).toBe(asked);
			// A Refresh does, and sees what changed.
			onGithub({ items: [report()] });
			expect(paths(await refreshed())).toEqual([
				"github/perf-bot/Perf Report.md",
			]);
		},
	);

	it("a failed read is an error that is tried again, not a failed review and not 'none'", async () => {
		onGithub({ items: [report()] });
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					artifacts: { items: [report()] },
				},
			},
			// A 5xx on a read is retried once (CAR-547): both tries fail.
			failNext: { op: "artifacts", status: 502, times: 2 },
		});
		const view = await pulled();
		expect(view.github.state).toBe("error");
		expect(view.github.error).toBeTruthy();
		expect(view.files).toEqual([]);
		// The review itself is fine, and the next cycle reads it.
		expect((await get("/review")).statusCode).toBe(200);
		expect(paths(await refreshed())).toEqual([
			"github/perf-bot/Perf Report.md",
		]);
	});

	it("skips what is over the file cap, with why, and imports the rest", async () => {
		const huge = "x".repeat(ARTIFACT_LIMITS.fileBytes + 1);
		onGithub({
			items: [
				report({ number: 1, name: "Huge", versions: [version(huge)] }),
				report({ number: 2, name: "Small" }),
			],
		});
		const view = await pulled();
		expect(paths(view)).toEqual(["github/perf-bot/Small.md"]);
		expect(view.github.skipped).toEqual([
			{
				name: "Huge",
				creator: "perf-bot",
				number: 1,
				reason: expect.stringMatching(/^Over 5 MiB/),
			},
		]);
		// Still there on a quiet read (the reason stands).
		expect((await list()).github.skipped).toHaveLength(1);
	});

	it("imports never push the reviewer's own uploads out of the review cap", async () => {
		// Imports fill their own room (importBytes) and stop there.
		const chunk = "y".repeat(ARTIFACT_LIMITS.fileBytes - 1000);
		const per = chunk.length + 1;
		const items: Items = [];
		for (let n = 1; n * per <= ARTIFACT_LIMITS.importBytes + 3 * per; n++) {
			items.push(
				report({
					number: n,
					name: `Big ${n}`,
					versions: [version(`${chunk}\n`)],
				}),
			);
		}
		onGithub({ items });
		const view = await pulled();
		const bytes = view.files.reduce(
			(n, f) => n + (f.artifact.after?.size ?? 0),
			0,
		);
		expect(bytes).toBeLessThanOrEqual(ARTIFACT_LIMITS.importBytes);
		expect(view.github.skipped.length).toBeGreaterThan(0);
		expect(view.github.skipped[0]?.reason).toMatch(/Over the import limit/);
		// The reviewer's own cap is whole: a full file still attaches.
		const store = new ArtifactStore(
			new RefStore(await repoOf()),
			id,
			view.attacher,
		);
		await expect(
			store.attach({
				commit: pr.head(),
				side: "head",
				path: "mine.md",
				content: new TextEncoder().encode(
					"z".repeat(ARTIFACT_LIMITS.fileBytes),
				),
				mediaType: "text/markdown",
			}),
		).resolves.toMatchObject({ path: "mine.md" });
	});

	it("hostile names and logins never become paths, links or markup", async () => {
		const evil = [
			"../../etc/passwd",
			"a/b",
			"line\nbreak",
			"\u202eevil",
			"x".repeat(150),
		];
		onGithub({
			items: [
				...evil.map((name, i) =>
					report({ number: i + 1, name, versions: [version("hi\n")] }),
				),
				// A creator with a slash or a bidi override.
				report({ number: 20, creator: "a/b", name: "ok" }),
				report({ number: 21, creator: "\u202ebot", name: "ok2" }),
				report({
					number: 22,
					name: "fine",
					versions: [version("hi\n", { actor: "a\u202eb" })],
				}),
				report({ number: 23, name: "<img src=x onerror=alert(1)>" }),
			],
		});
		const view = await pulled();
		// Only the names that are safe paths came in; everything else is
		// listed as skipped, with why (never silently dropped).
		for (const p of paths(view)) expect(p).toMatch(/^github\/perf-bot\//);
		expect(paths(view).sort()).toEqual([
			"github/perf-bot/<img src=x onerror=alert(1)>.md",
		]);
		expect(
			view.github.skipped.map((s) => s.number).sort((a, b) => a - b),
		).toEqual([1, 2, 3, 4, 5, 20, 21, 22]);
		// What is said of a skipped one is display text: no override, cut short.
		for (const row of view.github.skipped) {
			expect(isSafeLabel(row.name, 100)).toBe(true);
			expect(isSafeLabel(row.creator, 100)).toBe(true);
			expect(row.name.length).toBeLessThanOrEqual(100);
		}
		// The markup is text in the origin: React escapes it where it shows.
		expect(view.files[0]?.artifact.after?.origin?.name).toBe(
			"<img src=x onerror=alert(1)>",
		);
	});

	it("a made-up commit becomes the head's; a commit the review never saw is listed as other commits; neither can read as covered", async () => {
		const fake = "1234567890abcdef1234567890abcdef12345678";
		onGithub({
			items: [
				report({
					number: 1,
					name: "Made up",
					versions: [version("a\nb\n", { commit_oid: fake })],
				}),
				// A commit the repository has, that no patch set of the review had.
				report({
					number: 2,
					name: "Other",
					versions: [version("c\nd\n", { commit_oid: pr.mergeBase })],
				}),
			],
		});
		const view = await pulled();
		const madeUp = view.files.find((f) => f.artifact.path.includes("Made up"));
		expect(madeUp?.artifact.after).toMatchObject({
			commit: pr.head(),
			origin: { commit: fake },
		});
		// Attached at the merge base on the head side: a commit the review saw
		// only as a base, so it is carried or unplaced, never "current".
		const other = view.files.find((f) => f.artifact.path.includes("Other"));
		expect(other?.artifact.after?.commit).toBe(pr.mergeBase);
		expect(other?.artifact.after?.origin?.commit).toBe(pr.mergeBase);
		// Not placed on the head: an outdated or unplaced one, never the current.
		expect(
			other?.artifact.path.startsWith("Other commits/") ||
				other?.artifact.row?.after?.outdated != null,
		).toBe(true);
		// Both count, unreviewed: coverage is incomplete, never complete.
		expect(view.progress.lines.total).toBe(4);
		expect(view.progress.lines.reviewed).toBe(0);
	});

	it("names with spaces and Unicode map to a path and keep their text", async () => {
		onGithub({
			items: [report({ number: 1, name: "Rapport de performance été ✓" })],
		});
		const view = await pulled();
		expect(paths(view)).toEqual([
			"github/perf-bot/Rapport de performance été ✓.md",
		]);
	});

	it("the since view shows an imported file as any other (principle 9)", async () => {
		onGithub({ items: [report()] });
		await pulled();
		// Start the reviewer's patch set on the first head, then push.
		const view: ReviewView = (await get("/review")).json();
		const key = view.files[0]?.clusters[0]?.key ?? "";
		expect(
			(
				await post("/review/states", {
					revision: view.revision,
					changes: [{ key, state: "reviewed" }],
				})
			).statusCode,
		).toBe(200);
		const h2 = pr.moveHead({ "later.txt": "later\n" });
		// A new version on the new head: GitHub names it. (The push reset
		// the fake's scenario: GitHub's artifacts are set again.)
		onGithub({ items: [report()] });
		editGithub((items) => {
			items[0]?.versions.push(
				version("# Perf\n\np95: 60 ms\nrps: 900\n", {
					commit_oid: null,
					created_at: "2026-12-15T12:00:00Z",
				}),
			);
		});
		await post("/refresh", {});
		await (await session()).githubArtifactsIdle();
		// The viewer starts patch set 2 on it.
		const next: ReviewView = (await get(`/review?head=${h2}`)).json();
		const k2 = next.files[0]?.clusters[0]?.key ?? "";
		await post("/review/states", {
			revision: next.revision,
			changes: [{ key: k2, state: "reviewed" }],
		});
		const since = await get("/artifacts?since=1");
		expect(since.statusCode, since.body).toBe(200);
		const answer = since.json() as ArtifactsResponse;
		expect(answer.since).toBe(1);
		expect(answer.files.map((f) => f.artifact.path)).toContain(
			"github/perf-bot/Perf Report.md",
		);
		expect(answer.files[0]?.artifact.since).toBeDefined();
	});

	it("a 304 after a failed read clears the error: the last good answer still holds (I1)", async () => {
		onGithub({ items: [report()] });
		await pulled();
		// The next list read fails (a 502), then GitHub is unchanged.
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					artifacts: { items: [report()] },
				},
			},
			// A 5xx on a read is retried once (CAR-547): both tries fail.
			failNext: { op: "artifacts", status: 502, times: 2 },
		});
		const bad = await refreshed();
		expect(bad.github.state).toBe("error");
		// Imported text stays while the read is failing.
		expect(bad.files).toHaveLength(1);
		const good = await refreshed();
		expect(good.github).toMatchObject({ state: "ok", error: null });
		expect(good.files).toHaveLength(1);
	});

	it("a Refresh's pull reads as busy from the moment it is asked for, so the page keeps asking until it ends", async () => {
		onGithub({ items: [report()] });
		await pulled();
		const s = await session();
		const refreshing = s.refresh();
		// Asked at once, before the snapshot has moved and the pull started:
		// idle here would let the page stop on the answer from before.
		expect((await s.artifacts()).github.busy).toBe(true);
		await refreshing;
		await s.githubArtifactsIdle();
		expect((await s.artifacts()).github.busy).toBe(false);
	});

	it("one artifact that can't be read doesn't stop the others, is listed, and is read again (I2)", async () => {
		onGithub({
			items: [
				report({ number: 1, name: "Broken http", failRead: "http" }),
				report({ number: 2, name: "Fine" }),
				report({ number: 3, name: "Broken json", failRead: "json" }),
			],
		});
		const view = await pulled();
		expect(paths(view)).toEqual(["github/perf-bot/Fine.md"]);
		expect(view.github.state).toBe("ok");
		expect(view.github.skipped.map((r) => [r.number, r.reason])).toEqual([
			[1, expect.stringMatching(/^Couldn't be read/)],
			[3, expect.stringMatching(/^Couldn't be read/)],
		]);
		// GitHub's list is unchanged, yet the next cycle asks for the two it
		// could not read (no 304 for them), and not for the one it has.
		const onesBefore = artifactCalls("one").length;
		editGithub((items) => {
			delete items[0]?.failRead;
		});
		const again = await refreshed();
		expect(paths(again).sort()).toEqual([
			"github/perf-bot/Broken http.md",
			"github/perf-bot/Fine.md",
		]);
		expect(again.github.skipped.map((r) => r.number)).toEqual([3]);
		const reads = artifactCalls("one")
			.slice(onesBefore)
			.map((l) => /artifacts\/(\d+)/.exec(l)?.[1]);
		expect(reads.sort()).toEqual(["1", "3"]);
	});

	it("a restart does not fetch what is imported again (a fresh pull over an imported ref) (I3)", async () => {
		onGithub({ items: [report(), report({ number: 2, name: "Second" })] });
		const one = await pulled();
		const store = new ArtifactStore(
			new RefStore(await repoOf()),
			id,
			one.attacher,
		);
		const before = await store.read();
		expect(before).toHaveLength(2);
		const onesBefore = artifactCalls("one").length;
		const listsBefore = artifactCalls("list").length;
		// A new server: no in-session memory of what was dealt with.
		const registry2 = new SessionRegistry();
		try {
			const open2 = await registry2.open({ pr: pr.arg });
			const s2 = await registry2.get(open2.id);
			await s2.artifacts();
			await s2.githubArtifactsIdle();
			expect(artifactCalls("list").length).toBe(listsBefore + 1);
			expect(artifactCalls("one").length).toBe(onesBefore);
			expect(await store.read()).toEqual(before);
			expect((await s2.artifacts()).github.state).toBe("ok");
		} finally {
			await registry2.closeAll();
		}
	});

	it("the imported versions are capped across pulls, the newest win, the rest are listed (I4)", async () => {
		const restore = limit("importTotal", 5);
		try {
			const many = (n: number) =>
				Array.from({ length: n }, (_, i) =>
					version(`v${i + 1}\n`, {
						created_at: `2026-12-15T10:0${i}:00Z`,
					}),
				);
			onGithub({ items: [report({ versions: many(4) })] });
			const store = new ArtifactStore(
				new RefStore(await repoOf()),
				id,
				(await pulled()).attacher,
			);
			expect(await store.read()).toHaveLength(4);
			editGithub((items) => {
				const item = items[0];
				if (item) item.versions = many(7);
			});
			const view = await refreshed();
			const held = (await store.read()).map((v) => v.origin?.version).sort();
			expect(held).toEqual([1, 2, 3, 4, 7]);
			expect(view.github.skipped.map((r) => r.reason).sort()).toEqual([
				"Over the import version limit (version 5)",
				"Over the import version limit (version 6)",
			]);
			// Later pulls don't add more.
			editGithub((items) => {
				const item = items[0];
				if (item) item.versions = many(9);
			});
			await refreshed();
			expect(await store.read()).toHaveLength(5);
		} finally {
			restore();
		}
	});

	it("claimed commits get a pin each only up to a cap; the rest go on the head (I4)", async () => {
		const restore = limit("importPins", 1);
		try {
			const first = pr.head();
			const second = pr.moveHead({ "later.txt": "later\n" });
			await post("/refresh", {});
			onGithub({
				items: [
					report({
						versions: [
							version("a\n", {
								commit_oid: pr.mergeBase,
								created_at: "2026-12-15T10:00:00Z",
							}),
							version("b\n", {
								commit_oid: first,
								created_at: "2026-12-15T10:01:00Z",
							}),
							version("c\n", {
								commit_oid: second,
								created_at: "2026-12-15T10:02:00Z",
							}),
						],
					}),
				],
			});
			const view = await pulled();
			const store = new ArtifactStore(
				new RefStore(await repoOf()),
				id,
				view.attacher,
			);
			const read = await store.read();
			expect(read).toHaveLength(3);
			// One claimed commit got its pin (the newest version's); the others
			// sit on the head, with what GitHub said kept in their origin.
			const placed = new Set(read.map((v) => v.commit));
			expect(placed.size).toBe(1);
			expect(new Set(read.map((v) => v.origin?.commit))).toEqual(
				new Set([pr.mergeBase, first, second]),
			);
		} finally {
			restore();
		}
	});

	it("another reviewer's import is not shown as GitHub's (I5)", async () => {
		onGithub({ items: [report()] });
		const own = await pulled();
		const forger = new ArtifactStore(
			new RefStore(await repoOf()),
			id,
			"mallory",
		);
		const text = new TextEncoder().encode("trust me\n");
		const done = await forger.importVersions([
			{
				path: "github/copilot/Fake.md",
				content: text,
				mediaType: "text/markdown",
				commit: pr.head(),
				origin: {
					source: "github",
					number: 9,
					creator: "copilot",
					version: 1,
					actor: "copilot",
					at: "2026-12-15T10:00:00.000Z",
					name: "Fake",
					type: "generic",
					commit: null,
				},
			},
		]);
		expect(done.added).toHaveLength(1);
		const view = await list();
		expect(paths(view)).toEqual(paths(own));
		expect(view.files.every((f) => f.artifact.after?.attacher === "auto")).toBe(
			true,
		);
		expect(JSON.stringify(view.files)).not.toContain("Fake");
	});

	it("a rate limit is an error to try again later, not 'nothing for you'; a Refresh asks through its quiet (M8)", async () => {
		onGithub({ rateLimited: true, items: [report()] });
		const limited = await pulled();
		expect(limited.github.state).toBe("error");
		expect(limited.github.error).toMatch(/rate limit/i);
		onGithub({ items: [report()] });
		const view = await refreshed();
		expect(view.github.state).toBe("ok");
		expect(paths(view)).toEqual(["github/perf-bot/Perf Report.md"]);
	});

	it("an artifact of a type this doesn't know is listed, never dropped, and more than a page says so (M2)", async () => {
		const items: Items = Array.from({ length: 101 }, (_, i) =>
			report({ number: i + 1, name: `A${i + 1}`, versions: [version("x\n")] }),
		);
		const odd = items[100];
		if (odd) (odd as { type: string }).type = "notebook";
		onGithub({ items });
		const view = await pulled();
		const reasons = view.github.skipped.map((r) => r.reason);
		expect(reasons).toContain(
			"More than 100 artifacts on GitHub: the rest aren't read",
		);
		// Only the first page is read: artifact 101 is beyond it. The
		// importable ones are capped at importArtifacts, said as such.
		expect(view.files).toHaveLength(ARTIFACT_LIMITS.importArtifacts);
		expect(reasons.filter((r) => r === "Too many artifacts")).toHaveLength(
			100 - ARTIFACT_LIMITS.importArtifacts,
		);
		// An incomplete list proves nothing is deleted.
		expect(view.files.some((f) => f.artifact.after?.origin?.removed)).toBe(
			false,
		);
	});

	it("a type GitHub adds later is listed as not supported (M2)", async () => {
		const weird = report({ number: 2, name: "Notebook" });
		(weird as { type: string }).type = "notebook";
		onGithub({ items: [report(), weird] });
		const view = await pulled();
		expect(paths(view)).toEqual(["github/perf-bot/Perf Report.md"]);
		expect(view.github.skipped).toEqual([
			{
				name: "Notebook",
				creator: "perf-bot",
				number: 2,
				reason: "Type not supported",
			},
		]);
	});

	describe("'Older versions left out' only for versions that really were not imported (M3)", () => {
		const many = (n: number) =>
			Array.from({ length: n }, (_, i) =>
				version(`v${i + 1}\n`, {
					created_at: `2026-12-15T10:${String(i).padStart(2, "0")}:00Z`,
				}),
			);
		it("11 versions at once: the oldest is not read, and it says so", async () => {
			onGithub({ items: [report({ versions: many(11) })] });
			const view = await pulled();
			expect(view.github.skipped.map((r) => r.reason)).toEqual([
				"Older versions left out",
			]);
		});
		it("4 first, more later: the older ones came in an earlier pull, nothing is left out", async () => {
			onGithub({ items: [report({ versions: many(4) })] });
			await pulled();
			editGithub((items) => {
				const item = items[0];
				if (item) item.versions = many(13);
			});
			const view = await refreshed();
			expect(view.github.skipped).toEqual([]);
			expect(
				(
					await new ArtifactStore(
						new RefStore(await repoOf()),
						id,
						view.attacher,
					).read()
				).map((v) => v.origin?.version),
			).toHaveLength(13);
		});
	});
});

describe("githubArtifactPath and origins (untrusted text)", () => {
	it("appends the extension its type reads by, so two names never share a path", () => {
		expect(githubArtifactPath("octo", "Report", "generic")).toBe(
			"github/octo/Report.md",
		);
		expect(githubArtifactPath("octo", "Report", "embedded_html")).toBe(
			"github/octo/Report.html",
		);
		expect(githubArtifactPath("octo", "Report.md", "generic")).toBe(
			"github/octo/Report.md.md",
		);
	});

	it("refuses names and creators that are not one safe segment", () => {
		for (const [creator, name] of [
			["octo", "a/b"],
			["a/b", "x"],
			["octo", ""],
			["octo", "x\u0000y"],
			["octo", "x\u202ey"],
			["octo", "y".repeat(120)],
		] as const) {
			expect(githubArtifactPath(creator, name, "generic")).toBeNull();
		}
	});

	it("an origin with a control character, a bad key or a made-up commit is not one", () => {
		const good = {
			source: "github",
			number: 1,
			creator: "octo",
			version: 1,
			actor: "octo",
			at: "2026-12-15T10:00:00Z",
			name: "Report",
			type: "generic",
			commit: null,
		};
		expect(isArtifactOrigin(good)).toBe(true);
		for (const bad of [
			{ ...good, creator: "oc\u202eto" },
			{ ...good, actor: "" },
			{ ...good, number: 0 },
			{ ...good, version: 1.5 },
			{ ...good, type: "html" },
			{ ...good, commit: "abc" },
			{ ...good, source: "gitlab" },
		]) {
			expect(isArtifactOrigin(bad)).toBe(false);
		}
	});
});
