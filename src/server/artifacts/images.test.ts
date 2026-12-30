import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { png } from "../../../e2e/images.js";
import { writeFileAtomic } from "../../../test/fake-gh/atomic.mjs";
import {
	type FakeArtifacts,
	release,
	type Scenario,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import {
	ARTIFACT_LIMITS,
	type ArtifactsResponse,
} from "../../shared/artifacts.js";
import { assetUrl } from "../../shared/githubAssets.js";
import { buildApp } from "../app.js";
import { SessionRegistry } from "../registry.js";
import { GithubArtifactPush, RETRY_FIRST_MS } from "./push.js";
import { gitArtifactIo } from "./snapshot.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

type Item = FakeArtifacts["items"][number];

const RED = png(2, 2, [255, 0, 0, 255]);
const GREEN = png(2, 2, [0, 255, 0, 255]);
const SVG = new TextEncoder().encode(
	'<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>',
);
const text = (s: string) => new TextEncoder().encode(s);
/** The n-th upload's asset id, as the fake gh numbers them. */
const nth = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** An asset a test put on GitHub itself. */
const THEIRS = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "aaaaaaaa-0000-4000-8000-000000000002";
const md = (name: string, id: string) => `![${name}](${assetUrl(id)})`;

describe("images in review artifacts sync with GitHub (CAR-623)", () => {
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
	const onGithub = (): Item[] =>
		readScenario().prs["12"]?.artifacts?.items ?? [];
	const editGithub = (edit: (a: FakeArtifacts) => void) =>
		editScenario((s) => {
			const entry = s.prs["12"];
			if (!entry) throw new Error("no PR 12");
			entry.artifacts ??= { items: [] };
			edit(entry.artifacts);
		});
	const putAsset = (asset: string, bytes: Uint8Array) =>
		editScenario((s) => {
			s.assets ??= {};
			s.assets[asset] = Buffer.from(bytes).toString("base64");
		});
	/** An artifact on GitHub with these versions' bodies, a minute apart. */
	const onPr = (
		number: number,
		name: string,
		bodies: string[],
		creator = "perf-bot",
	) =>
		editGithub((a) =>
			a.items.push({
				number,
				creator,
				name,
				type: "generic",
				versions: bodies.map((body, i) => ({
					commit_oid: null,
					body,
					actor: creator,
					created_at: `2026-12-15T10:0${i}:00Z`,
				})),
			}),
		);
	const newVersion = (number: number, body: string, at: string) =>
		editGithub((a) =>
			a.items
				.find((x) => x.number === number)
				?.versions.push({
					commit_oid: null,
					body,
					actor: "perf-bot",
					created_at: at,
				}),
		);
	const uploads = () => readScenario().uploads ?? [];
	const assetBytes = (asset: string) =>
		Buffer.from(readScenario().assets?.[asset] ?? "", "base64");
	const bodies = (name: string) =>
		onGithub()
			.find((a) => a.name === name && !a.deleted)
			?.versions.map((v) => v.body) ?? [];
	const calls = (what: RegExp) =>
		pr
			.ghLog()
			.split("\n")
			.filter((l) => what.test(l));
	const puts = () => calls(/ -X PUT /);
	const downloads = () => calls(/^api https:\/\/github\.com\/user-attachments/);

	const get = (path: string, headers: Record<string, string> = {}) =>
		app.inject({
			method: "GET",
			url: `/api/r/${id}${path}`,
			headers: { host, ...headers },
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
	const storeOf = async () => {
		const store = (await session()).artifactStore;
		if (!store) throw new Error("no store");
		return store;
	};
	const list = async (): Promise<ArtifactsResponse> => {
		const res = await get("/artifacts");
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const idle = async () => (await session()).githubArtifactsIdle();
	const settled = async (): Promise<ArtifactsResponse> => {
		await list();
		await idle();
		return list();
	};
	const refresh = async () => {
		expect((await post("/refresh", {})).statusCode).toBe(200);
		await idle();
	};
	const refreshed = async () => {
		await settled();
		await refresh();
		return list();
	};
	const attach = async (
		path: string,
		content: Uint8Array,
		side: "head" | "base" = "head",
		mediaType = "image/png",
	) => (await session()).attachArtifact({ side, path, content, mediaType });
	const toggle = async (path: string, on: boolean) => {
		const res = await post("/artifacts/sync", { path, on });
		expect(res.statusCode, res.body).toBe(200);
		return res.json() as ArtifactsResponse;
	};
	const syncOf = (v: ArtifactsResponse, path: string) =>
		v.sync.find((s) => s.path === path);
	const fileOf = (v: ArtifactsResponse, path: string) =>
		v.files.find((f) => f.artifact.path === path);
	const paths = (v: ArtifactsResponse) =>
		v.files.map((f) => f.artifact.path).sort();
	const skipped = (v: ArtifactsResponse) =>
		v.github.skipped.map((s) => s.reason);

	describe("push", () => {
		it("turning it on uploads the image once and writes the artifact as that one image", async () => {
			const v = await attach("shots/before_after.png", RED);
			expect(syncOf(await settled(), "shots/before_after.png")).toMatchObject({
				state: "off",
			});
			expect(uploads()).toEqual([]);
			await toggle("shots/before_after.png", true);
			const view = await settled();
			const name = "shots - before_after.png";
			expect(syncOf(view, "shots/before_after.png")).toMatchObject({
				state: "ok",
				name,
			});
			expect(uploads()).toEqual([
				{ id: nth(1), name, contentType: "image/png" },
			]);
			expect(assetBytes(nth(1))).toEqual(Buffer.from(RED));
			// The name as alt text, its underscores kept from reading as emphasis.
			expect(bodies(name)).toEqual([
				`![shots - before\\_after.png](${assetUrl(nth(1))})`,
			]);
			expect((await (await storeOf()).links()).assets.get(v.blob)).toBe(nth(1));
			// The temp file of the upload is named by us, never by the artifact.
			expect(calls(/uploads\.github\.com/)[0]).toMatch(
				/--input \S*crb-upload-[^/\s]+[/\\]image$/,
			);
			// A check finds GitHub has it: nothing uploaded or written again.
			await refresh();
			await settled();
			expect(uploads()).toHaveLength(1);
			expect(puts()).toHaveLength(1);
			// And it never comes back as an import: not shown, not even stored.
			expect(paths(await list())).toEqual(["shots/before_after.png"]);
			expect(await (await storeOf()).read()).toHaveLength(1);
		});

		it("a new version follows with its own upload; the same bytes are never uploaded twice", async () => {
			await attach("shot.png", RED);
			await toggle("shot.png", true);
			await settled();
			await attach("shot.png", GREEN);
			await settled();
			// Back to the first bytes, and off and on again: the first upload.
			await attach("shot.png", RED);
			await settled();
			await toggle("shot.png", false);
			await toggle("shot.png", true);
			await settled();
			expect(uploads().map((u) => u.id)).toEqual([nth(1), nth(2)]);
			expect(bodies("shot.png")).toEqual([
				md("shot.png", nth(1)),
				md("shot.png", nth(2)),
				md("shot.png", nth(1)),
			]);
		});

		it("both sides, the base as '<name> - base'; identical bytes are one upload", async () => {
			await attach("shot.png", RED);
			await attach("shot.png", RED, "base");
			await toggle("shot.png", true);
			await settled();
			expect(uploads()).toHaveLength(1);
			expect(bodies("shot.png")).toEqual([md("shot.png", nth(1))]);
			expect(bodies("shot - base.png")).toEqual([
				md("shot - base.png", nth(1)),
			]);
			expect(paths(await refreshed())).toEqual(["shot.png"]);
		});

		/** A push of its own with its timers captured: a server started again. */
		const restarted = async () => {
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
		/** Attached and turned on in the store (no session push). */
		const synced = async (content: Uint8Array = RED) => {
			const store = await storeOf();
			await store.attach({
				commit: pr.head(),
				side: "head",
				path: "shot.png",
				content,
				mediaType: "image/png",
			});
			await store.setSync("shot.png", true, "shot.png");
		};

		it("the write failing after the upload: the retry and a restart reuse the upload", async () => {
			await synced();
			const first = await restarted();
			editScenario((s) => {
				s.failNext = { op: "artifact-push", status: 502, times: 2 };
			});
			first.push.changed("shot.png");
			await first.push.idle();
			await first.fire();
			expect(first.push.stateOf("shot.png")).toMatchObject({ state: "failed" });
			first.stop();
			const again = await restarted();
			await again.push.check();
			await again.push.idle();
			expect(again.push.stateOf("shot.png")).toEqual({ state: "ok" });
			expect(uploads()).toHaveLength(1);
			expect(bodies("shot.png")).toEqual([md("shot.png", nth(1))]);
			again.stop();
		});

		it("GitHub already showing these bytes (uploaded elsewhere): nothing is uploaded or written", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", [md("a caption of theirs", THEIRS)], "Octo_Cat");
			await synced();
			const { push, store, stop } = await restarted();
			await push.check();
			await push.idle();
			expect(push.stateOf("shot.png")).toEqual({ state: "ok" });
			expect(uploads()).toEqual([]);
			expect(puts()).toEqual([]);
			expect([...(await store.links()).assets.values()]).toEqual([THEIRS]);
			stop();
		});

		it("another image of theirs on GitHub is not overwritten by an older one", async () => {
			putAsset(THEIRS, GREEN);
			editGithub((a) =>
				a.items.push({
					number: 1,
					creator: "Octo_Cat",
					name: "shot.png",
					type: "generic",
					versions: [
						{
							commit_oid: null,
							body: md("shot.png", THEIRS),
							actor: "Octo_Cat",
							created_at: "2099-01-01T00:00:00Z",
						},
					],
				}),
			);
			await synced();
			const { push, stop } = await restarted();
			await push.check();
			await push.idle();
			expect(push.stateOf("shot.png")).toEqual({ state: "changed" });
			expect(uploads()).toEqual([]);
			expect(puts()).toEqual([]);
			stop();
		});

		it("no write access says so and isn't tried again; nothing is written", async () => {
			await attach("shot.png", RED);
			editScenario((s) => {
				s.failNext = { op: "asset-upload", status: 404 };
			});
			await toggle("shot.png", true);
			const view = await settled();
			expect(syncOf(view, "shot.png")).toMatchObject({
				state: "failed",
				reason: "No write access to the PR's artifacts",
				retrying: false,
			});
			await refresh();
			await settled();
			expect(calls(/uploads\.github\.com/)).toHaveLength(1);
			expect(puts()).toEqual([]);
		});

		it("a refusal is said with GitHub's reason and not sent again as is", async () => {
			await attach("shot.png", RED);
			editScenario((s) => {
				s.failNext = {
					op: "asset-upload",
					status: 422,
					message: "Content type is not allowed",
				};
			});
			await toggle("shot.png", true);
			const view = await settled();
			expect(syncOf(view, "shot.png")).toMatchObject({
				state: "failed",
				reason: "GitHub refused it: Content type is not allowed",
				retrying: false,
			});
			await refresh();
			await settled();
			expect(calls(/uploads\.github\.com/)).toHaveLength(1);
			expect(puts()).toEqual([]);
		});

		it("a 5xx is tried again with the backoff; the rate limit waits as GitHub says", async () => {
			await synced();
			const { push, timers, fire, stop } = await restarted();
			editScenario((s) => {
				s.failNext = { op: "asset-upload", status: 502 };
			});
			push.changed("shot.png");
			await push.idle();
			expect(timers.map((t) => t.ms)).toEqual([RETRY_FIRST_MS]);
			editScenario((s) => {
				s.failNext = { op: "asset-upload", status: 429, retryAfter: 1800 };
			});
			await fire();
			expect(push.stateOf("shot.png")).toMatchObject({
				state: "failed",
				retrying: true,
			});
			const [wait] = timers.map((t) => t.ms);
			expect(wait).toBeGreaterThan(1_700_000);
			expect(wait).toBeLessThanOrEqual(1_800_000);
			// A check before then leaves it to the retry that is waiting.
			await push.check();
			await push.idle();
			expect(calls(/uploads\.github\.com/)).toHaveLength(2);
			await fire();
			expect(push.stateOf("shot.png")).toEqual({ state: "ok" });
			expect(uploads()).toHaveLength(1);
			stop();
		});

		it("gh signed in as another account: nothing is uploaded", async () => {
			await attach("shot.png", RED);
			await settled();
			editScenario((s) => {
				s.user = { login: "somebody-else" };
			});
			await toggle("shot.png", true);
			const view = await settled();
			expect(syncOf(view, "shot.png")).toMatchObject({
				state: "failed",
				reason: "gh is signed in as another account",
			});
			expect(calls(/uploads\.github\.com/)).toEqual([]);
			expect(puts()).toEqual([]);
		});

		it("turned off while the upload is under way: the artifact is not written", async () => {
			await attach("shot.png", RED);
			editScenario((s) => {
				s.hold = [...(s.hold ?? []), "asset-upload"];
			});
			await toggle("shot.png", true);
			await vi.waitFor(
				() => expect(calls(/uploads\.github\.com/)).toHaveLength(1),
				{ timeout: 10_000 },
			);
			await toggle("shot.png", false);
			release(scenarioPath(), "asset-upload");
			await settled();
			expect(puts()).toEqual([]);
		});

		it("only an image's own bytes are uploaded: a file that isn't what its name says never is", async () => {
			await (await storeOf()).attach({
				commit: pr.head(),
				side: "head",
				path: "shot.png",
				content: text("-----BEGIN PRIVATE KEY-----\n"),
				mediaType: "image/png",
			});
			await toggle("shot.png", true);
			const view = await settled();
			expect(syncOf(view, "shot.png")).toMatchObject({
				state: "failed",
				reason: "The file isn't the image its name says",
			});
			expect(calls(/uploads\.github\.com/)).toEqual([]);
			expect(puts()).toEqual([]);
		});

		it("AVIF, BMP and ICO can't sync, said why", async () => {
			const bmp = Uint8Array.from([0x42, 0x4d, ...new Array(20).fill(0)]);
			await attach("shot.bmp", bmp, "head", "image/bmp");
			expect(syncOf(await settled(), "shot.bmp")).toMatchObject({
				state: "unsupported",
				reason: "GitHub takes PNG, JPEG, GIF, WebP and SVG images only",
			});
			const res = await post("/artifacts/sync", {
				path: "shot.bmp",
				on: true,
			});
			expect(res.statusCode).toBe(400);
			expect(calls(/uploads\.github\.com/)).toEqual([]);
		});

		it("a Markdown artifact that links local files is sent as it is: nothing is uploaded", async () => {
			await attach("shot.png", RED);
			await attach(
				"notes.md",
				text("![x](shot.png)\n"),
				"head",
				"text/markdown",
			);
			await toggle("notes.md", true);
			await settled();
			expect(bodies("notes.md")).toEqual(["![x](shot.png)\n"]);
			expect(calls(/uploads\.github\.com/)).toEqual([]);
		});
	});

	describe("pull", () => {
		it("an artifact that is one image with an image's name is an image file", async () => {
			putAsset(THEIRS, RED);
			putAsset(OTHER, SVG);
			onPr(1, "shot.png", [md("shot", THEIRS)]);
			onPr(2, "chart.svg", [
				`<img width="2" height="2" alt="Image" src="${assetUrl(OTHER)}" />`,
			]);
			const view = await settled();
			expect(paths(view)).toEqual([
				"github/perf-bot/chart.svg",
				"github/perf-bot/shot.png",
			]);
			const shot = fileOf(view, "github/perf-bot/shot.png");
			expect(shot?.artifact.after).toMatchObject({
				mediaType: "image/png",
				size: RED.byteLength,
				attacher: "auto",
			});
			expect(shot?.binary).toBe(true);
			expect(view.progress.files.reviewed).toBe(0);
			const served = await get(
				`/files/${shot?.index}/blob?revision=${view.revision}&side=new`,
			);
			expect(served.statusCode, served.body).toBe(200);
			expect(served.rawPayload).toEqual(Buffer.from(RED));
		});

		it("anything else stays Markdown: a caption, no image name, a type GitHub doesn't take", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", [`${md("a", THEIRS)}\n\nwith a caption`]);
			onPr(2, "screens", [md("a", THEIRS)]);
			onPr(3, "shot.bmp", [md("a", THEIRS)]);
			const view = await settled();
			expect(paths(view)).toEqual([
				"github/perf-bot/screens.md",
				"github/perf-bot/shot.bmp.md",
				"github/perf-bot/shot.png.md",
			]);
			expect(downloads()).toEqual([]);
		});

		it("only exactly an asset's URL is ever fetched: nothing else of a body reaches gh", async () => {
			const hostile = [
				`https://github.com/user-attachments/assets/${THEIRS}/../../../../user`,
				`${assetUrl(THEIRS)}?x=$(id)`,
				`https://github.com.evil.example/user-attachments/assets/${THEIRS}`,
				"--input=/etc/passwd",
			];
			hostile.forEach((url, i) => {
				onPr(i + 1, `shot${i}.png`, [`![a](${url})`]);
			});
			const view = await settled();
			expect(view.files).toHaveLength(hostile.length);
			expect(paths(view).every((p) => p.endsWith(".png.md"))).toBe(true);
			expect(calls(/user-attachments|etc\/passwd|\$\(id\)/)).toEqual([]);
		});

		it("over the cap, not the image it says, or gone: a row with the reason, never silent", async () => {
			const big = new Uint8Array(ARTIFACT_LIMITS.fileBytes + 1);
			big.set(RED);
			putAsset(THEIRS, big);
			putAsset(OTHER, text("<html>not an image</html>"));
			onPr(1, "big.png", [md("a", THEIRS)]);
			onPr(2, "page.png", [md("a", OTHER)]);
			onPr(3, "gone.png", [md("a", nth(9))]);
			const view = await settled();
			expect(view.files).toEqual([]);
			expect(skipped(view).sort()).toEqual([
				"Image not found (version 1)",
				"Not the image its name says (version 1)",
				"Over 5 MiB (version 1)",
			]);
		});

		it("a download that fails is said and tried again, the artifact's versions together", async () => {
			putAsset(THEIRS, RED);
			putAsset(OTHER, GREEN);
			onPr(1, "shot.png", [md("a", THEIRS), md("a", OTHER)]);
			editScenario((s) => {
				s.failNext = { op: "asset-download", status: 502, times: 2 };
			});
			const view = await settled();
			expect(view.files).toEqual([]);
			expect(skipped(view)).toEqual(["Couldn't be read, tried again later"]);
			await refresh();
			const after = await list();
			expect(skipped(after)).toEqual([]);
			expect(
				fileOf(after, "github/perf-bot/shot.png")?.artifact.row?.after
					?.versions,
			).toHaveLength(2);
		});

		it("a changed image never stays reviewed", async () => {
			putAsset(THEIRS, RED);
			putAsset(OTHER, GREEN);
			onPr(1, "shot.png", [md("a", THEIRS)]);
			const one = await settled();
			const changes = (one.files[0]?.clusters ?? []).map((c) => ({
				key: c.key,
				state: "reviewed" as const,
			}));
			const marked = await post("/artifacts/states", {
				revision: one.revision,
				changes,
			});
			expect(marked.statusCode, marked.body).toBe(200);
			expect((marked.json() as ArtifactsResponse).progress.files.reviewed).toBe(
				1,
			);
			newVersion(1, md("a", OTHER), "2026-12-16T10:00:00Z");
			await refresh();
			const two = await list();
			expect(two.progress.files.reviewed).toBe(0);
		});

		it("one held as Markdown stays so, with its path, when it becomes one image", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", ["TODO: screenshot\n"]);
			expect(paths(await settled())).toEqual(["github/perf-bot/shot.png.md"]);
			newVersion(1, md("a", THEIRS), "2026-12-16T10:00:00Z");
			await refresh();
			const view = await list();
			expect(paths(view)).toEqual(["github/perf-bot/shot.png.md"]);
			expect(view.files[0]?.artifact.row?.after?.versions).toHaveLength(2);
			expect(downloads()).toEqual([]);
		});

		it("an image edited into text is a Markdown file, and the image says it isn't GitHub's now", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", [md("a", THEIRS)]);
			const one = await settled();
			expect(one.files[0]?.artifact.after?.origin?.replaced).toBeUndefined();
			newVersion(1, "Replaced by a note\n", "2026-12-16T10:00:00Z");
			await refresh();
			const view = await list();
			expect(paths(view)).toEqual([
				"github/perf-bot/shot.png",
				"github/perf-bot/shot.png.md",
			]);
			expect(
				fileOf(view, "github/perf-bot/shot.png")?.artifact.after?.origin
					?.replaced,
			).toBe(true);
			expect(
				fileOf(view, "github/perf-bot/shot.png.md")?.artifact.after?.origin
					?.replaced,
			).toBeUndefined();
		});

		it("the other machine's image imports as an image file; once the link is here it is not shown twice", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", [md("shot.png", THEIRS)], "Octo_Cat");
			const view = await settled();
			expect(paths(view)).toEqual(["github/Octo_Cat/shot.png"]);
			// This machine's own file of those bytes, and the link, arrive.
			await attach("shot.png", RED);
			const store = await storeOf();
			await store.setSync("shot.png", true, "shot.png");
			await store.link("shot.png", 1);
			expect(paths(await list())).toEqual(["shot.png"]);
		});
	});

	describe("the asset route", () => {
		it("serves an asset's image with its type, immutable; an SVG sandboxed", async () => {
			putAsset(THEIRS, RED);
			putAsset(OTHER, SVG);
			const res = await get(`/github-asset/${THEIRS}`);
			expect(res.statusCode, res.body).toBe(200);
			expect(res.headers["content-type"]).toBe("image/png");
			expect(res.headers["cache-control"]).toContain("immutable");
			expect(res.headers["x-content-type-options"]).toBe("nosniff");
			expect(res.rawPayload).toEqual(Buffer.from(RED));
			const again = await get(`/github-asset/${THEIRS}`, {
				"if-none-match": String(res.headers.etag),
			});
			expect(again.statusCode).toBe(304);
			expect(downloads()).toHaveLength(1);
			const svg = await get(`/github-asset/${OTHER}`);
			expect(svg.headers["content-type"]).toBe("image/svg+xml");
			expect(svg.headers["content-security-policy"]).toContain("sandbox");
		});

		it("takes only an asset's id: nothing else reaches gh", async () => {
			for (const bad of [
				"x",
				THEIRS.toUpperCase(),
				`${THEIRS}x`,
				`${THEIRS}%3Fa%3Db`,
				"..%2F..%2Fuser",
				"https%3A%2F%2Fexample.com",
			]) {
				const res = await get(`/github-asset/${bad}`);
				expect([400, 404], bad).toContain(res.statusCode);
			}
			expect(calls(/user-attachments/)).toEqual([]);
		});

		it("an image only: not other bytes, not over the cap, not one that isn't there", async () => {
			putAsset(THEIRS, text("<html><script>alert(1)</script></html>"));
			const big = new Uint8Array(10 * 1024 * 1024 + 1);
			big.set(RED);
			putAsset(OTHER, big);
			expect((await get(`/github-asset/${THEIRS}`)).statusCode).toBe(415);
			expect((await get(`/github-asset/${OTHER}`)).statusCode).toBe(413);
			const gone = await get(`/github-asset/${nth(9)}`);
			expect(gone.statusCode).toBe(404);
			expect(gone.headers["cache-control"] ?? "").not.toContain("immutable");
		});

		it("is behind the access key", async () => {
			putAsset(THEIRS, RED);
			const keyed = await buildApp(registry, { accessKey: "k3y" });
			const res = await keyed.inject({
				method: "GET",
				url: `/api/r/${id}/github-asset/${THEIRS}`,
				headers: { host: "localhost" },
			});
			await keyed.close();
			expect(res.statusCode).toBe(401);
			expect(downloads()).toEqual([]);
		});
	});
});
