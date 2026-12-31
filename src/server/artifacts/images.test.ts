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
import { RefStore } from "../review/refStore.js";
import { uploadAsset } from "./assets.js";
import {
	GithubArtifactPull,
	IMAGE_RETRY_FIRST_MS,
	newPullMemory,
} from "./github.js";
import { GithubArtifactPush, RETRY_FIRST_MS, UPLOAD_TRIES } from "./push.js";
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
	const uploadCalls = () => calls(/^api https:\/\/uploads\.github\.com\//);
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
			expect((await (await storeOf()).links()).assets.get(v.blob)).toEqual([
				nth(1),
			]);
			// The temp file of the upload is named by us, never by the artifact.
			expect(uploadCalls()[0]).toMatch(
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

		it("GitHub already showing these bytes (uploaded elsewhere): nothing is uploaded or written, on any later check", async () => {
			putAsset(THEIRS, RED);
			// Another alt text, and older than the version here.
			onPr(1, "shot.png", [md("a caption of theirs", THEIRS)], "Octo_Cat");
			await synced();
			const { push, store, stop } = await restarted();
			for (let i = 0; i < 2; i++) {
				await push.check();
				await push.idle();
				expect(push.stateOf("shot.png")).toEqual({ state: "ok" });
			}
			expect(uploads()).toEqual([]);
			expect(puts()).toEqual([]);
			expect(downloads()).toHaveLength(1);
			expect([...(await store.links()).assets.values()]).toEqual([[THEIRS]]);
			stop();
		});

		it("either of two assets recorded for the same bytes is this version (two machines)", async () => {
			const v = await attach("shot.png", RED);
			const store = await storeOf();
			await store.recordAsset(v.blob, THEIRS);
			await store.recordAsset(v.blob, OTHER);
			await store.setSync("shot.png", true, "shot.png");
			// GitHub shows the first, in the editor's form, later than ours.
			editGithub((a) =>
				a.items.push({
					number: 1,
					creator: "Octo_Cat",
					name: "shot.png",
					type: "generic",
					versions: [
						{
							commit_oid: null,
							body: `<img alt="x" src="${assetUrl(THEIRS)}" />`,
							actor: "Octo_Cat",
							created_at: "2099-01-01T00:00:00Z",
						},
					],
				}),
			);
			const { push, stop } = await restarted();
			await push.check();
			await push.idle();
			expect(push.stateOf("shot.png")).toEqual({ state: "ok" });
			expect(puts()).toEqual([]);
			expect(downloads()).toEqual([]);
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
			expect(uploadCalls()).toHaveLength(1);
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
			expect(uploadCalls()).toHaveLength(1);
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
			expect(uploadCalls()).toHaveLength(2);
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
			expect(uploadCalls()).toEqual([]);
			expect(puts()).toEqual([]);
		});

		it("turned off while the upload is under way: the artifact is not written", async () => {
			await attach("shot.png", RED);
			editScenario((s) => {
				s.hold = [...(s.hold ?? []), "asset-upload"];
			});
			await toggle("shot.png", true);
			await vi.waitFor(() => expect(uploadCalls()).toHaveLength(1), {
				timeout: 10_000,
			});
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
			expect(uploadCalls()).toEqual([]);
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
			expect(uploadCalls()).toEqual([]);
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
			expect(uploadCalls()).toEqual([]);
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
			const text = fileOf(view, "github/perf-bot/shot.png.md")?.artifact.after;
			expect(text?.origin?.replaced).toBeUndefined();
			// Removing the text file here doesn't make the image current again.
			await (await storeOf()).remove(text?.id ?? "");
			const after = await list();
			expect(paths(after)).toEqual(["github/perf-bot/shot.png"]);
			expect(after.files[0]?.artifact.after?.origin?.replaced).toBe(true);
		});

		it("an image artifact's older text goes into its .md file, said as replaced", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", ["TODO: screenshot\n", md("a", THEIRS)]);
			const view = await settled();
			expect(paths(view)).toEqual([
				"github/perf-bot/shot.png",
				"github/perf-bot/shot.png.md",
			]);
			expect(skipped(view)).toEqual([]);
			const image = fileOf(view, "github/perf-bot/shot.png")?.artifact.after;
			const text = fileOf(view, "github/perf-bot/shot.png.md")?.artifact.after;
			expect(image?.origin?.replaced).toBeUndefined();
			expect(text?.origin).toMatchObject({ version: 1, replaced: true });
			// It stays an image artifact: the next image goes to the image file.
			putAsset(OTHER, GREEN);
			newVersion(1, md("a", OTHER), "2026-12-16T10:00:00Z");
			await refresh();
			expect(
				fileOf(await list(), "github/perf-bot/shot.png")?.artifact.after?.origin
					?.version,
			).toBe(3);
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

	describe("a newest version left out for good is never read as the current one (CAR-651)", () => {
		const TEXT = "github/perf-bot/shot.png.md";
		const IMAGE = "github/perf-bot/shot.png";
		const NOT_IT = "Not the image its name says (version 2)";
		const NOT_AN_IMAGE = text("<html>not an image</html>");
		const originOf = (v: ArtifactsResponse, path: string) =>
			fileOf(v, path)?.artifact.after?.origin;
		/** A pull with nothing remembered, as after `crb serve` restarts. */
		const restartedPull = async () => {
			const pull = new GithubArtifactPull({
				ref: { owner: "acme", repo: "widget", number: 12 },
				store: await storeOf(),
				head: () => pr.head(),
				hasCommit: async () => false,
				prUrl: () => "",
				signal: new AbortController().signal,
				viewer: "octo-cat",
			});
			pull.start();
			await pull.idle();
			return pull.state.skipped.map((s) => s.reason);
		};
		const versions = async () =>
			(await (await storeOf()).read()).map(
				(v) => `${v.origin?.version} ${v.path}`,
			);

		/** The viewer's artifacts ref: its tip and the versions recorded left out. */
		const record = async () => {
			const { tip, events } = await new RefStore(await repoOf()).readEventsAt(
				(await storeOf()).ref,
			);
			return {
				tip,
				leftOut: events.flatMap((e) =>
					e.type === "artifact-left-out" ? [[e.number, e.version]] : [],
				),
			};
		};

		it("is recorded once, however many new sessions read it again", async () => {
			putAsset(OTHER, NOT_AN_IMAGE);
			onPr(1, "shot.png", ["TODO\n", md("a", OTHER)]);
			await settled();
			const first = await record();
			expect(first.leftOut).toEqual([[1, 2]]);
			for (let i = 0; i < 3; i++)
				expect(await restartedPull()).toEqual([NOT_IT]);
			expect(await record()).toEqual(first);
		});

		it("older text beside it says it was replaced, after a restart too", async () => {
			putAsset(OTHER, NOT_AN_IMAGE);
			onPr(1, "shot.png", ["TODO\n", md("a", OTHER)]);
			const view = await settled();
			expect(paths(view)).toEqual([TEXT]);
			expect(originOf(view, TEXT)).toMatchObject({
				version: 1,
				replaced: true,
			});
			expect(skipped(view)).toEqual([NOT_IT]);
			// Said again by every later session: the row, and the label.
			expect(await restartedPull()).toEqual([NOT_IT]);
			expect(originOf(await list(), TEXT)?.replaced).toBe(true);
			// And v2 doesn't turn up as Markdown, though the text is all we hold.
			expect(await versions()).toEqual([`1 ${TEXT}`]);
		});

		it("the skipped image doesn't turn the artifact into a Markdown one: the next image is an image file", async () => {
			putAsset(OTHER, NOT_AN_IMAGE);
			onPr(1, "shot.png", ["TODO\n", md("a", OTHER)]);
			await settled();
			await restartedPull();
			putAsset(THEIRS, RED);
			newVersion(1, md("a", THEIRS), "2026-12-16T10:00:00Z");
			await refresh();
			const view = await list();
			expect(await versions()).toEqual([`1 ${TEXT}`, `3 ${IMAGE}`]);
			// The newer one that imports is current; the text still isn't.
			expect(originOf(view, IMAGE)).toMatchObject({ version: 3 });
			expect(originOf(view, IMAGE)?.replaced).toBeUndefined();
			expect(originOf(view, TEXT)?.replaced).toBe(true);
		});

		it("an image already imported says so too, until a newer one imports", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", [md("a", THEIRS)]);
			expect(originOf(await settled(), IMAGE)?.replaced).toBeUndefined();
			putAsset(OTHER, NOT_AN_IMAGE);
			newVersion(1, md("a", OTHER), "2026-12-16T10:00:00Z");
			await refresh();
			const view = await list();
			expect(originOf(view, IMAGE)).toMatchObject({
				version: 1,
				replaced: true,
			});
			expect(skipped(view)).toEqual([NOT_IT]);
			expect(await restartedPull()).toEqual([NOT_IT]);
			putAsset(nth(7), GREEN);
			newVersion(1, md("a", nth(7)), "2026-12-17T10:00:00Z");
			await refresh();
			const next = await list();
			expect(originOf(next, IMAGE)).toMatchObject({ version: 3 });
			expect(originOf(next, IMAGE)?.replaced).toBeUndefined();
		});

		it("so for every reason it is left out: too big, gone, refused by the store", async () => {
			const big = new Uint8Array(ARTIFACT_LIMITS.fileBytes + 1);
			big.set(RED);
			putAsset(THEIRS, big);
			onPr(1, "big.png", ["TODO\n", md("a", THEIRS)]);
			onPr(2, "gone.png", ["TODO\n", md("a", nth(9))]);
			onPr(3, "long", ["TODO\n", "x".repeat(ARTIFACT_LIMITS.fileBytes + 1)]);
			onPr(4, "binary", ["TODO\n", "a\u0000b"]);
			// A version whose maker's name can't be shown safely.
			onPr(5, "actor", ["TODO\n", "newer\n"]);
			editGithub((a) => {
				const v = a.items.find((x) => x.number === 5)?.versions[1];
				if (v) v.actor = "evil\u202e";
			});
			const view = await settled();
			expect(skipped(view).sort()).toEqual([
				"Image not found (version 2)",
				"Not a safe name or time",
				"Not text",
				"Over 5 MiB (version 2)",
				"Over 5 MiB (version 2)",
			]);
			expect(view.files.map((f) => f.artifact.after?.origin?.replaced)).toEqual(
				[true, true, true, true, true],
			);
		});

		it("an older version left out changes nothing: the newest stays current", async () => {
			putAsset(THEIRS, RED);
			putAsset(OTHER, NOT_AN_IMAGE);
			onPr(1, "shot.png", [md("a", OTHER), md("a", THEIRS)]);
			const view = await settled();
			expect(originOf(view, IMAGE)).toMatchObject({ version: 2 });
			expect(originOf(view, IMAGE)?.replaced).toBeUndefined();
			expect((await record()).leftOut).toEqual([]);
		});

		it("the row is said again by a new session even when both versions have one time", async () => {
			putAsset(OTHER, NOT_AN_IMAGE);
			editGithub((a) =>
				a.items.push({
					number: 1,
					creator: "perf-bot",
					name: "shot.png",
					type: "generic",
					versions: ["TODO\n", md("a", OTHER)].map((body) => ({
						commit_oid: null,
						body,
						actor: "perf-bot",
						created_at: "2026-12-15T10:00:00Z",
					})),
				}),
			);
			await settled();
			expect(await restartedPull()).toEqual([NOT_IT]);
		});

		it("the since view says it too", async () => {
			const startPatchset = async (head?: string) => {
				const review = (
					await get(head ? `/review?head=${head}` : "/review")
				).json();
				const res = await post("/review/states", {
					revision: review.revision,
					changes: [
						{ key: review.files[0]?.clusters[0]?.key, state: "reviewed" },
					],
				});
				expect(res.statusCode, res.body).toBe(200);
			};
			putAsset(OTHER, NOT_AN_IMAGE);
			onPr(1, "shot.png", ["TODO\n", md("a", OTHER)]);
			await settled();
			await startPatchset();
			await startPatchset(pr.moveHead({ "later.txt": "later\n" }));
			const res = await get("/artifacts?since=1");
			expect(res.statusCode, res.body).toBe(200);
			const since: ArtifactsResponse = res.json();
			expect(since.since).toBe(1);
			expect(originOf(since, TEXT)?.replaced).toBe(true);
			await idle();
		});
	});

	describe("images are not transferred again and again", () => {
		/** A pull of its own on a clock the test moves; `again` is a new session. */
		const pulling = async () => {
			const store = await storeOf();
			const repo = await repoOf();
			const memory = newPullMemory();
			let now = Date.parse("2026-12-30T10:00:00Z");
			const make = () =>
				new GithubArtifactPull({
					ref: { owner: "acme", repo: "widget", number: 12 },
					store,
					head: () => pr.head(),
					hasCommit: async () => false,
					prUrl: () => "",
					signal: new AbortController().signal,
					now: () => now,
					memory,
					viewer: "octo-cat",
				});
			expect(repo).not.toBe("");
			let pull = make();
			const run = async (force = false) => {
				pull.start(force);
				await pull.idle();
				return pull.state;
			};
			return {
				store,
				memory,
				run,
				reasons: () => pull.state.skipped.map((s) => s.reason),
				/** The clock moves on, then the cycle's pull runs. */
				after: async (ms: number) => {
					now += ms;
					return run();
				},
				again: () => {
					pull = make();
				},
			};
		};
		const downloadsOf = (asset: string) =>
			downloads().filter((l) => l.includes(asset)).length;
		const UNREAD = "Couldn't be read, tried again later";
		/** A PNG by its signature, `size` bytes. */
		const pngOf = (size: number) => {
			const bytes = new Uint8Array(size);
			bytes.set(RED.subarray(0, 8));
			return bytes;
		};
		const limitImports = (bytes: number) => {
			const limits = ARTIFACT_LIMITS as unknown as Record<string, number>;
			const was = limits.importBytes as number;
			limits.importBytes = bytes;
			return () => {
				limits.importBytes = was;
			};
		};

		it("one version that keeps failing doesn't keep the others out, and is asked for less and less often", async () => {
			putAsset(THEIRS, RED);
			putAsset(OTHER, GREEN);
			editScenario((s) => {
				// A 408: asked once a try (a 5xx is tried twice by gh's reads).
				s.failAssets = { [OTHER]: 408 };
			});
			onPr(1, "shot.png", [md("a", OTHER), md("a", THEIRS)]);
			const pull = await pulling();
			await pull.run();
			expect(pull.reasons()).toEqual([UNREAD]);
			expect((await pull.store.read()).map((v) => v.origin?.version)).toEqual([
				2,
			]);
			await pull.after(IMAGE_RETRY_FIRST_MS / 2);
			expect(downloadsOf(OTHER)).toBe(1);
			expect(pull.reasons()).toEqual([UNREAD]);
			await pull.after(IMAGE_RETRY_FIRST_MS / 2);
			expect(downloadsOf(OTHER)).toBe(2);
			// Doubled.
			await pull.after(IMAGE_RETRY_FIRST_MS);
			expect(downloadsOf(OTHER)).toBe(2);
			await pull.after(IMAGE_RETRY_FIRST_MS);
			expect(downloadsOf(OTHER)).toBe(3);
			// A new session remembers the wait, and still says why.
			pull.again();
			await pull.run();
			expect(downloadsOf(OTHER)).toBe(3);
			expect(pull.reasons()).toEqual([UNREAD]);
			// The one that was read is never read again.
			expect(downloadsOf(THEIRS)).toBe(1);
			// Readable now (a Refresh asks at once): it joins, and as the older
			// version it is never the current one.
			editScenario((s) => {
				delete s.failAssets;
			});
			await pull.run(true);
			expect(pull.reasons()).toEqual([]);
			expect((await pull.store.read()).map((v) => v.origin?.version)).toEqual([
				1, 2,
			]);
			const view = await list();
			expect(view.files[0]?.artifact.after?.origin?.version).toBe(2);
		});

		it("a 4xx that won't change (410, 451, 422) reads as gone, not asked for again", async () => {
			putAsset(THEIRS, RED);
			for (const [i, status] of [410, 451, 422].entries()) {
				editScenario((s) => {
					s.failAssets = { ...s.failAssets, [nth(i + 1)]: status };
				});
				onPr(i + 1, `shot${i}.png`, [md("a", nth(i + 1))]);
			}
			const pull = await pulling();
			await pull.run();
			expect(pull.reasons()).toEqual(
				Array(3).fill("Image not found (version 1)"),
			);
			expect(downloads()).toHaveLength(3);
			await pull.after(24 * 60 * 60_000);
			expect(downloads()).toHaveLength(3);
			expect(pull.memory.retries.size).toBe(0);
		});

		it("what was skipped for good isn't downloaded again by a new session, and a download stops at what can still be taken", async () => {
			const restore = limitImports(150_000);
			try {
				putAsset(THEIRS, pngOf(100_000));
				putAsset(OTHER, pngOf(100_000));
				putAsset(nth(1), text("<html>no</html>"));
				onPr(1, "a.png", [md("a", THEIRS)]);
				onPr(2, "b.png", [md("a", OTHER)]);
				onPr(3, "c.png", [md("a", nth(1))]);
				const pull = await pulling();
				await pull.run();
				const reasons = [
					"Over the import limit (version 1)",
					"Not the image its name says (version 1)",
				];
				expect(pull.reasons()).toEqual(reasons);
				expect(downloads()).toHaveLength(3);
				// Stopped at the 50,000 left, not read whole.
				expect(pull.memory.over.get(OTHER)).toBe(50_000);
				pull.again();
				await pull.run();
				expect(pull.reasons()).toEqual(reasons);
				expect(downloads()).toHaveLength(3);
			} finally {
				restore();
			}
		});

		it("one over the file cap is downloaded once, not by each new session", async () => {
			putAsset(THEIRS, pngOf(ARTIFACT_LIMITS.fileBytes + 1));
			onPr(1, "a.png", [md("a", THEIRS)]);
			const pull = await pulling();
			await pull.run();
			pull.again();
			await pull.run();
			expect(pull.reasons()).toEqual(["Over 5 MiB (version 1)"]);
			expect(downloads()).toHaveLength(1);
		});

		it("the rate limit keeps what was downloaded, and waits as long as GitHub says", async () => {
			putAsset(THEIRS, RED);
			putAsset(OTHER, GREEN);
			editScenario((s) => {
				s.failAssets = { [OTHER]: 429 };
				s.failAssetsRetryAfter = 1800;
			});
			onPr(1, "shot.png", [md("a", OTHER), md("a", THEIRS)]);
			onPr(2, "next.png", [md("a", THEIRS)]);
			const pull = await pulling();
			expect((await pull.run()).state).toBe("error");
			expect((await pull.store.read()).map((v) => v.origin?.version)).toEqual([
				2,
			]);
			editScenario((s) => {
				delete s.failAssets;
			});
			await pull.after(29 * 60_000);
			expect(downloadsOf(OTHER)).toBe(1);
			expect((await pull.after(2 * 60_000)).state).toBe("ok");
			expect(downloadsOf(OTHER)).toBe(2);
			// The kept one once; the artifact not reached yet, after.
			expect(downloadsOf(THEIRS)).toBe(2);
			expect(await pull.store.read()).toHaveLength(3);
		});

		it("while the newest image can't be read, older text waits: the artifact stays an image", async () => {
			putAsset(THEIRS, RED);
			editScenario((s) => {
				s.failAssets = { [THEIRS]: 408 };
			});
			onPr(1, "shot.png", ["TODO\n", md("a", THEIRS)]);
			const pull = await pulling();
			await pull.run();
			expect(await pull.store.read()).toEqual([]);
			editScenario((s) => {
				delete s.failAssets;
			});
			await pull.run(true);
			expect((await pull.store.read()).map((v) => v.path).sort()).toEqual([
				"github/perf-bot/shot.png",
				"github/perf-bot/shot.png.md",
			]);
		});

		it("what was left out for good stays listed while an older version is retried (CAR-651)", async () => {
			const NOT_IT = "Not the image its name says (version 2)";
			putAsset(nth(1), text("<html>no</html>"));
			putAsset(OTHER, GREEN);
			editScenario((s) => {
				s.failAssets = { [OTHER]: 408 };
			});
			onPr(1, "shot.png", [md("a", OTHER), md("a", nth(1))]);
			const pull = await pulling();
			await pull.run();
			expect(pull.reasons()).toEqual([NOT_IT, UNREAD]);
			// A new session within the wait says them from what is remembered.
			pull.again();
			await pull.run();
			expect(pull.reasons()).toEqual([NOT_IT, UNREAD]);
			// The retry can't read the artifact at all: the same, then and after.
			editGithub((a) => {
				const item = a.items[0];
				if (item) item.failRead = "http";
			});
			await pull.after(IMAGE_RETRY_FIRST_MS);
			expect(pull.reasons()).toEqual([NOT_IT, UNREAD]);
			pull.again();
			await pull.run();
			expect(pull.reasons()).toEqual([NOT_IT, UNREAD]);
		});

		it("the viewer's own imported image is recorded: attaching those bytes and syncing uploads nothing", async () => {
			putAsset(THEIRS, RED);
			onPr(1, "shot.png", [md("shot.png", THEIRS)], "Octo_Cat");
			await settled();
			const v = await attach("shot.png", RED);
			expect((await (await storeOf()).links()).assets.get(v.blob)).toEqual([
				THEIRS,
			]);
			await toggle("shot.png", true);
			await settled();
			expect(uploads()).toEqual([]);
			expect(bodies("shot 2.png")).toEqual([md("shot 2.png", THEIRS)]);
		});

		it(`after ${UPLOAD_TRIES} unanswered uploads of the same bytes it waits for a Refresh, a new version or a toggle`, async () => {
			await synced();
			const first = await restarted();
			editScenario((s) => {
				s.failNext = {
					op: "asset-upload",
					status: 502,
					times: 2 * UPLOAD_TRIES,
				};
			});
			first.push.changed("shot.png");
			await first.push.idle();
			await first.fire();
			await first.fire();
			const waiting = {
				state: "failed",
				reason: "GitHub didn't confirm the upload; Refresh tries again",
				retrying: false,
			};
			expect(first.push.stateOf("shot.png")).toEqual(waiting);
			expect(first.timers).toEqual([]);
			expect(uploadCalls()).toHaveLength(UPLOAD_TRIES);
			// The background's check, and a new session's, upload nothing.
			await first.push.check();
			await first.push.idle();
			const second = await restarted();
			await second.push.check();
			await second.push.idle();
			expect(second.push.stateOf("shot.png")).toEqual(waiting);
			expect(uploadCalls()).toHaveLength(UPLOAD_TRIES);
			// A Refresh tries again, as often again.
			await second.push.check({ refresh: true });
			await second.push.idle();
			await second.fire();
			await second.fire();
			expect(uploadCalls()).toHaveLength(2 * UPLOAD_TRIES);
			// So does a toggle (and a new version): it lands now.
			second.push.changed("shot.png");
			await second.push.idle();
			expect(second.push.stateOf("shot.png")).toEqual({ state: "ok" });
			expect(uploadCalls()).toHaveLength(2 * UPLOAD_TRIES + 1);
			first.stop();
			second.stop();
		});

		it("both sides with the same bytes: a lost answer isn't uploaded twice in a round", async () => {
			await synced();
			await (await storeOf()).attach({
				commit: pr.head(),
				side: "base",
				path: "shot.png",
				content: RED,
				mediaType: "image/png",
			});
			const { push, fire, stop } = await restarted();
			editScenario((s) => {
				s.failNext = { op: "asset-upload", status: 502 };
			});
			push.changed("shot.png");
			await push.idle();
			expect(uploadCalls()).toHaveLength(1);
			await fire();
			expect(push.stateOf("shot.png")).toEqual({ state: "ok" });
			expect(uploadCalls()).toHaveLength(2);
			expect(uploads()).toHaveLength(1);
			stop();
		});

		it("an upload has longer than a read to answer", async () => {
			editScenario((s) => {
				s.hold = [...(s.hold ?? []), "asset-upload"];
			});
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const up = uploadAsset(4242, {
					name: "shot.png",
					mediaType: "image/png",
					bytes: RED,
				});
				await vi.waitFor(() => expect(uploadCalls()).toHaveLength(1), {
					timeout: 10_000,
				});
				await vi.advanceTimersByTimeAsync(5 * 60_000);
				release(scenarioPath(), "asset-upload");
				expect(await up).toEqual({ kind: "ok", id: nth(1) });
			} finally {
				vi.useRealTimers();
			}
		});

		it("turned off while the repository is being read: nothing is uploaded", async () => {
			await attach("shot.png", RED);
			editScenario((s) => {
				s.hold = [...(s.hold ?? []), "repo-id"];
			});
			await toggle("shot.png", true);
			await vi.waitFor(
				() => expect(calls(/^api repos\/acme\/widget -i$/)).toHaveLength(1),
				{ timeout: 10_000 },
			);
			await toggle("shot.png", false);
			release(scenarioPath(), "repo-id");
			await settled();
			expect(uploadCalls()).toEqual([]);
		});

		it("the rate limit on the repository's read waits as long as GitHub says", async () => {
			await synced();
			const { push, timers, stop } = await restarted();
			editScenario((s) => {
				s.failNext = { op: "repo-id", status: 429, retryAfter: 1800 };
			});
			push.changed("shot.png");
			await push.idle();
			expect(timers[0]?.ms).toBeGreaterThan(1_700_000);
			stop();
		});

		it("GitHub's image read while pushing: the rate limit waits as GitHub says; other bytes are read once", async () => {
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
			const { push, timers, fire, stop } = await restarted();
			editScenario((s) => {
				s.failNext = { op: "asset-download", status: 429, retryAfter: 1800 };
			});
			await push.check();
			await push.idle();
			expect(timers[0]?.ms).toBeGreaterThan(1_700_000);
			await fire();
			expect(push.stateOf("shot.png")).toEqual({ state: "changed" });
			await push.check();
			await push.idle();
			expect(downloadsOf(THEIRS)).toBe(2);
			stop();
		});

		it("an upload's refusal is shown clean and short", async () => {
			await attach("shot.png", RED);
			editScenario((s) => {
				s.failNext = {
					op: "asset-upload",
					status: 422,
					message: `bad\u202e\u0007 type ${"x".repeat(300)}`,
				};
			});
			await toggle("shot.png", true);
			const sync = syncOf(await settled(), "shot.png");
			const reason = sync?.state === "failed" ? sync.reason : "";
			expect(reason).toMatch(/^GitHub refused it: bad type x+\u2026$/);
			expect(reason.length).toBeLessThan(150);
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
