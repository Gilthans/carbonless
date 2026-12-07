import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prView } from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import {
	ARTIFACT_LIMITS,
	type ArtifactsResponse,
	type ArtifactVersion,
} from "../../shared/artifacts.js";
import type { ReviewView } from "../../shared/types.js";
import { buildApp } from "../app.js";
import { runGit } from "../git.js";
import { SessionRegistry } from "../registry.js";
import { RefStore } from "../review/refStore.js";
import { ArtifactStore } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const SVG =
	'<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>';
const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.from("pixels"),
]);

interface Part {
	fields?: Record<string, string>;
	file?: { name: string; content: Buffer | string; type?: string };
}

/** A multipart body as a browser's FormData sends it. */
function form({ fields = {}, file }: Part) {
	const boundary = "----crbtest1234";
	const parts: Buffer[] = [];
	for (const [name, value] of Object.entries(fields)) {
		parts.push(
			Buffer.from(
				`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
			),
		);
	}
	if (file) {
		parts.push(
			Buffer.from(
				`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type ?? "application/octet-stream"}\r\n\r\n`,
			),
			Buffer.from(file.content),
			Buffer.from("\r\n"),
		);
	}
	parts.push(Buffer.from(`--${boundary}--\r\n`));
	return {
		payload: Buffer.concat(parts),
		"content-type": `multipart/form-data; boundary=${boundary}`,
	};
}

describe("artifact routes", () => {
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
		// The loopback Host check needs the real listening port.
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

	const get = (path: string, of = id) =>
		app.inject({
			method: "GET",
			url: `/api/r/${of}${path}`,
			headers: { host },
		});
	const post = (path: string, payload: unknown, of = id) =>
		app.inject({
			method: "POST",
			url: `/api/r/${of}${path}`,
			headers: { host },
			payload: payload as object,
		});
	const upload = (part: Part, of = id) => {
		const { payload, "content-type": type } = form(part);
		return app.inject({
			method: "POST",
			url: `/api/r/${of}/artifacts`,
			headers: { host, "content-type": type },
			payload,
		});
	};
	const attach = async (
		path: string,
		content: Buffer | string,
		side = "head",
		extra: Record<string, string> = {},
	): Promise<ArtifactVersion> => {
		const res = await upload({
			fields: { side, path, ...extra },
			file: { name: path, content },
		});
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	const list = async (of = id): Promise<ArtifactsResponse> => {
		const res = await get("/artifacts", of);
		expect(res.statusCode, res.body).toBe(200);
		return res.json();
	};
	/** Starts the reviewer's patch set on `head` (a Files mark), as the page does. */
	const startPatchset = async (head?: string) => {
		const view: ReviewView = (
			await get(head ? `/review?head=${head}` : "/review")
		).json();
		const key = view.files[0]?.clusters[0]?.key ?? "";
		const res = await post("/review/states", {
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		});
		expect(res.statusCode, res.body).toBe(200);
	};

	it("lists rows with a carry badge after a push", async () => {
		await startPatchset();
		const h1 = pr.head();
		const version = await attach("report.txt", "a\nb\n");
		expect(version).toMatchObject({
			commit: h1,
			side: "head",
			mediaType: "text/plain",
		});
		const before = await list();
		expect(before).toMatchObject({
			shared: false,
			writable: true,
			unplaced: [],
		});
		expect(before.files).toHaveLength(1);
		expect(before.files[0]?.artifact.row?.after).toMatchObject({
			outdated: null,
		});

		const h2 = pr.moveHead({ "later.txt": "later\n" });
		await startPatchset(h2);
		const after = await list();
		const row = after.files[0]?.artifact.row?.after;
		expect(row?.version.id).toBe(version.id);
		expect(row?.outdated).toMatchObject({ fromCommit: h1, patchset: 1 });
		// Progress counts the (unreviewed) artifact line, never the Files'.
		expect(after.progress.lines.total).toBeGreaterThan(0);
		expect(after.progress.lines.reviewed).toBe(0);
	});

	it("attach first, no patch set started, then a push: the version is possibly outdated (patch set null), not unplaced", async () => {
		const h1 = pr.head();
		const version = await attach("report.txt", "a\nb\n");
		const h2 = pr.moveHead({ "later.txt": "later\n" });
		const refreshed = await post("/refresh", {});
		expect(refreshed.json()).toMatchObject({ snapshotHead: h2 });
		const view = await list();
		expect(view.unplaced).toEqual([]);
		const shown = view.files[0]?.artifact.row?.after;
		expect(shown?.version.id).toBe(version.id);
		expect(shown?.outdated).toEqual({ fromCommit: h1, patchset: null });
	});

	it("a reviewer who has not started still sees 'possibly outdated', not unplaced", async () => {
		// Dana attached on the PR's first head and started her patch set 1 there
		// (her refs in the review's clone); the viewer has no patch set at all.
		const h1 = pr.head();
		const repo = ((await registry.get(id)) as unknown as { repo: string }).repo;
		await new ArtifactStore(new RefStore(repo), id, "dana").attach({
			commit: h1,
			side: "head",
			path: "report.txt",
			content: new TextEncoder().encode("a\nb\n"),
			mediaType: "text/plain",
		});
		const reviewer = `refs/crb/reviews/${id}/reviewers/dana`;
		await runGit(repo, ["update-ref", `${reviewer}/patchsets/1`, h1]);
		await runGit(repo, [
			"update-ref",
			`${reviewer}/patchsets/1-base`,
			pr.mergeBase,
		]);
		const h2 = pr.moveHead({ "later.txt": "later\n" });
		// No patch set: a refresh moves the viewer onto the new head.
		const refreshed = await post("/refresh", {});
		expect(refreshed.json()).toMatchObject({ snapshotHead: h2 });
		const view = await list();
		expect(view.unplaced).toEqual([]);
		// Her version names her, never the viewer.
		expect(view.files[0]?.artifact.row?.after?.version.reviewer).toBe("dana");
		// Dana's commit, nobody's number here: no patch set to show.
		expect(view.files[0]?.artifact.row?.after?.outdated).toEqual({
			fromCommit: h1,
			patchset: null,
		});
	});

	it("upload attaches as the viewer", async () => {
		const version = await attach("notes/report.md", "# Hi\n");
		const view = await list();
		expect(version.attacher).toBe("human");
		expect(version.reviewer).toBe(view.attacher);
		// In the viewer's own artifacts ref, never another reviewer's.
		const session = await registry.get(id);
		const repo = (session as unknown as { repo: string }).repo;
		const stored = await new ArtifactStore(
			new RefStore(repo),
			id,
			view.attacher,
		).read();
		expect(stored.map((s) => s.id)).toEqual([version.id]);
		expect(version.mediaType).toBe("text/markdown");
		// Defaults to the snapshot's head.
		expect(version.commit).toBe(pr.head());
		// And a named commit: the base side, on the merge base.
		const onBase = await attach("old.txt", "x\n", "base", {
			commit: pr.mergeBase,
		});
		expect(onBase).toMatchObject({ side: "base", commit: pr.mergeBase });
		const defaultBase = await attach("old2.txt", "x\n", "base");
		expect(defaultBase.commit).toBe(pr.mergeBase);
	});

	it("takes the media type from an allow-list by extension, never the client's", async () => {
		const html = await upload({
			fields: { side: "head", path: "page.html" },
			file: {
				name: "page.html",
				content: "<script>1</script>",
				type: "text/plain",
			},
		});
		expect(html.statusCode).toBe(415);
		const noExt = await upload({
			fields: { side: "head", path: "README" },
			file: { name: "README", content: "x", type: "text/plain" },
		});
		expect(noExt.statusCode).toBe(415);
		// A client that says image/png about text: refused by the signature.
		const fake = await upload({
			fields: { side: "head", path: "a.png" },
			file: { name: "a.png", content: "not a png", type: "image/png" },
		});
		expect(fake.statusCode).toBe(415);
		const bin = await upload({
			fields: { side: "head", path: "a.txt" },
			file: { name: "a.txt", content: Buffer.from([0x61, 0, 0x62]) },
		});
		expect(bin.statusCode).toBe(415);
		expect((await list()).files).toEqual([]);
	});

	it("rejects an unsafe path with 400 and an oversize file with 413", async () => {
		for (const path of [
			"../x",
			"/etc/x",
			"a/../b",
			"a\\b",
			"-x",
			".git/config",
		]) {
			const res = await upload({
				fields: { side: "head", path },
				file: { name: "x", content: "x" },
			});
			expect(res.statusCode, `${path}: ${res.body}`).toBe(400);
		}
		const badSide = await upload({
			fields: { side: "both", path: "a.txt" },
			file: { name: "a.txt", content: "x" },
		});
		expect(badSide.statusCode).toBe(400);
		const noFile = await upload({ fields: { side: "head", path: "a.txt" } });
		expect(noFile.statusCode).toBe(400);
		const unknownCommit = await upload({
			fields: { side: "head", path: "a.txt", commit: "0".repeat(40) },
			file: { name: "a.txt", content: "x" },
		});
		expect(unknownCommit.statusCode).toBe(400);
		const big = await upload({
			fields: { side: "head", path: "big.txt" },
			file: {
				name: "big.txt",
				content: "a".repeat(ARTIFACT_LIMITS.fileBytes + 1),
			},
		});
		expect(big.statusCode).toBe(413);
		expect((await list()).files).toEqual([]);
	});

	it.each([
		["a foreign Origin", { origin: "https://evil.example" }],
		["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
	])(
		"refuses a cross-site multipart upload (%s) and attaches nothing",
		async (_, headers) => {
			const { payload, "content-type": type } = form({
				fields: { side: "head", path: "report.txt" },
				file: { name: "report.txt", content: "forged\n" },
			});
			const res = await app.inject({
				method: "POST",
				url: `/api/r/${id}/artifacts`,
				headers: { host, "content-type": type, ...headers },
				payload,
			});
			expect(res.statusCode, res.body).toBe(403);
			expect((await list()).files).toEqual([]);
		},
	);

	it("serves an SVG with SVG_CSP and an image as itself, text as text/plain", async () => {
		await attach("pic.svg", SVG);
		await attach("shot.png", PNG);
		await attach("report.md", "<b>bold</b>\n");
		const files = (await list()).files;
		const at = (path: string) =>
			files.findIndex((f) => f.artifact.path === path);

		const svg = await get(
			`/artifacts/${at("pic.svg")}/blob?side=after&version=${files[at("pic.svg")]?.artifact.after?.id}`,
		);
		expect(svg.statusCode, svg.body).toBe(200);
		expect(svg.headers["content-type"]).toBe("image/svg+xml");
		expect(svg.headers["content-security-policy"]).toMatch(/sandbox/);
		expect(svg.headers["content-security-policy"]).toMatch(
			/default-src 'none'/,
		);
		expect(svg.headers["cache-control"]).toBe(
			"private, max-age=31536000, immutable",
		);
		expect(svg.headers["x-content-type-options"]).toBe("nosniff");
		expect(svg.body).toBe(SVG);

		const png = await get(`/artifacts/${at("shot.png")}/blob?side=after`);
		expect(png.headers["content-type"]).toBe("image/png");
		expect(png.headers["content-security-policy"]).not.toMatch(/sandbox/);
		expect(png.rawPayload.equals(PNG)).toBe(true);

		const md = await get(`/artifacts/${at("report.md")}/blob?side=after`);
		expect(md.headers["content-type"]).toBe("text/plain; charset=utf-8");
		expect(md.headers["x-content-type-options"]).toBe("nosniff");
		expect(md.body).toBe("<b>bold</b>\n");

		// No such side or file, a bad query.
		expect(
			(await get(`/artifacts/${at("pic.svg")}/blob?side=before`)).statusCode,
		).toBe(404);
		expect((await get("/artifacts/99/blob?side=after")).statusCode).toBe(404);
		expect((await get("/artifacts/0/blob?side=left")).statusCode).toBe(400);
		expect((await get("/artifacts/x/blob?side=after")).statusCode).toBe(400);
	});

	it("serves another version of the same file by id, and no other path's", async () => {
		const v1 = await attach("report.txt", "one\n");
		await attach("other.txt", "two\n");
		const v2 = await attach("report.txt", "three\n");
		const files = (await list()).files;
		const i = files.findIndex((f) => f.artifact.path === "report.txt");
		const j = files.findIndex((f) => f.artifact.path === "other.txt");
		expect((await get(`/artifacts/${i}/blob?side=after`)).body).toBe("three\n");
		expect(
			(await get(`/artifacts/${i}/blob?side=after&version=${v1.id}`)).body,
		).toBe("one\n");
		expect(
			(await get(`/artifacts/${i}/blob?side=after&version=${v2.id}`)).body,
		).toBe("three\n");
		const other = await attach("other.txt", "z\n");
		expect(
			(await get(`/artifacts/${i}/blob?side=after&version=${other.id}`))
				.statusCode,
		).toBe(404);
		expect(j).toBeGreaterThanOrEqual(0);
	});

	it("a version's blob is served by its version id, whoever attached it", async () => {
		const other = await new ArtifactStore(
			new RefStore(
				((await registry.get(id)) as unknown as { repo: string }).repo,
			),
			id,
			"dana",
		).attach({
			commit: pr.mergeBase,
			side: "head",
			path: "lost.txt",
			content: new TextEncoder().encode("lost\n"),
			mediaType: "text/plain",
		});
		const view = await list();
		const i = view.files.findIndex((f) => f.artifact.path === "lost.txt");
		expect(i).toBeGreaterThanOrEqual(0);
		const res = await get(
			`/artifacts/${i}/blob?side=after&version=${other.id}`,
		);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.body).toBe("lost\n");
		expect(
			(await get(`/artifacts/${i}/blob?side=after&version=${"0".repeat(26)}`))
				.statusCode,
		).toBe(404);
	});

	it("blob of a non-allow-listed media type is 415", async () => {
		// The event parser never lets one in; if one got here (an allow-list
		// that shrank, a bug), its bytes are still never sent as a page.
		const v = await attach("evil.txt", "<script>1</script>");
		const session = await registry.get(id);
		if (!session) throw new Error("no session");
		const spy = vi
			.spyOn(session, "artifactBlob")
			.mockResolvedValue({ ...v, mediaType: "text/html" });
		const res = await get("/artifacts/0/blob?side=after");
		expect(res.statusCode).toBe(415);
		expect(res.body).not.toContain("<script>");
		spy.mockRestore();
		expect((await get("/artifacts/0/blob?side=after")).statusCode).toBe(200);
	});

	describe("the Files routes on the tab's revision (CAR-438)", () => {
		it("serves a text artifact's hunks, batch and context by the tab's revision", async () => {
			const v1 = await attach("notes.txt", "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n");
			await attach("notes.txt", "a\nb\nc\nd\ne\nf\ng\nh\ni\nJ\n", "base");
			const view = await list();
			const i = view.files.findIndex((f) => f.artifact.path === "notes.txt");
			// Its path is the attached one (the tree's), its pair key apart.
			expect(view.files[i]?.path).toBe("notes.txt");
			expect(view.files[i]?.artifact.key).toMatch(/^[0-9a-z]{26}\.\./);
			expect(v1.path).toBe("notes.txt");
			const rev = encodeURIComponent(view.revision);
			const hunks = await get(`/files/${i}/hunks?revision=${rev}`);
			expect(hunks.statusCode, hunks.body).toBe(200);
			const body = hunks.json();
			expect(body.newLineCount).toBe(10);
			const lines = body.hunks.flatMap(
				(h: { lines: { kind: string; text: string }[] }) => h.lines,
			);
			expect(
				lines.filter((l: { kind: string }) => l.kind !== "context"),
			).toEqual([
				expect.objectContaining({ kind: "del", text: "J" }),
				expect.objectContaining({ kind: "add", text: "j" }),
			]);
			const batch = await get(`/files/hunks?revision=${rev}&indexes=${i}`);
			expect(batch.statusCode, batch.body).toBe(200);
			expect(batch.json().files[0].hunks).toEqual(body);
			const context = await get(
				`/files/${i}/context?revision=${rev}&newFrom=1&newTo=3`,
			);
			expect(context.statusCode, context.body).toBe(200);
			expect(context.json().map((l: { text: string }) => l.text)).toEqual([
				"a",
				"b",
				"c",
			]);
			// No interdiff on an artifacts revision: its since view is its own.
			for (const path of [
				`/files/${i}/hunks?revision=${rev}&from=1`,
				`/files/hunks?revision=${rev}&indexes=${i}&from=1`,
				`/files/${i}/context?revision=${rev}&newFrom=1&newTo=3&from=1`,
				`/files/${i}/blob?revision=${rev}&side=new&from=1`,
			]) {
				expect((await get(path)).statusCode, path).toBe(400);
			}
			// A revision no tab served: stale, as a Files one.
			expect(
				(await get(`/files/${i}/hunks?revision=${"f".repeat(64)}`)).statusCode,
			).toBe(409);
		});

		it("serves an image artifact's sides on the blob route, never a text one", async () => {
			await attach("shot.png", PNG);
			await attach("pic.svg", SVG);
			await attach("report.md", "<b>bold</b>\n");
			const view = await list();
			const at = (path: string) =>
				view.files.findIndex((f) => f.artifact.path === path);
			const rev = encodeURIComponent(view.revision);
			const png = await get(
				`/files/${at("shot.png")}/blob?revision=${rev}&side=new`,
			);
			expect(png.statusCode, png.body).toBe(200);
			expect(png.headers["content-type"]).toBe("image/png");
			expect(png.rawPayload.equals(PNG)).toBe(true);
			// An added file has no old side.
			expect(
				(await get(`/files/${at("shot.png")}/blob?revision=${rev}&side=old`))
					.statusCode,
			).toBe(404);
			const svg = await get(
				`/files/${at("pic.svg")}/blob?revision=${rev}&side=new`,
			);
			expect(svg.headers["content-security-policy"]).toMatch(/sandbox/);
			// Text is never served as an image.
			expect(
				(await get(`/files/${at("report.md")}/blob?revision=${rev}&side=new`))
					.statusCode,
			).toBe(415);
			// An artifact's Markdown has no repo tree to embed from.
			expect(
				(await get(`/tree/blob?revision=${rev}&path=shot.png`)).statusCode,
			).toBe(404);
			// The image's one file-level change, and its hunks are none.
			const hunks = await get(`/files/${at("shot.png")}/hunks?revision=${rev}`);
			expect(hunks.json()).toEqual({ hunks: [], newLineCount: 0 });
		});
	});

	it("marks lines as the viewer, a stale revision is 409", async () => {
		await attach("report.txt", "a\nb\n");
		const view = await list();
		const key = view.files[0]?.clusters[0]?.key ?? "";
		const stale = await post("/artifacts/states", {
			revision: "nope",
			changes: [{ key, state: "reviewed" }],
		});
		expect(stale.statusCode).toBe(409);
		const res = await post("/artifacts/states", {
			revision: view.revision,
			changes: [{ key, state: "reviewed" }],
		});
		expect(res.statusCode, res.body).toBe(200);
		const marked: ArtifactsResponse = res.json();
		expect(marked.progress.lines.reviewed).toBeGreaterThan(0);
		expect((await list()).progress.lines.reviewed).toBeGreaterThan(0);
		const unknown = await post("/artifacts/states", {
			revision: marked.revision,
			changes: [{ key: "nothing", state: "reviewed" }],
		});
		expect(unknown.statusCode).toBe(400);
	});

	it("as-of and non-viewer sessions cannot write (404 no-artifacts)", async () => {
		await attach("report.txt", "a\n");
		const mine = await list();
		// An as-of review finds the head by the PR's commits.
		pr.scenario({
			prs: {
				12: {
					view: prView({ headRefOid: pr.head(), baseRefName: "main" }),
					graphql: {
						commits: [
							{
								commit: {
									oid: pr.head(),
									committedDate: "2026-01-01T00:00:00Z",
								},
							},
						],
					},
				},
			},
		});
		for (const req of [
			{ pr: pr.arg, viewer: "someone-else" },
			{ pr: pr.arg, asOf: "2099-01-01T00:00:00Z" },
		]) {
			const other = await registry.open(req);
			const up = await upload(
				{
					fields: { side: "head", path: "x.txt" },
					file: { name: "x.txt", content: "x" },
				},
				other.id,
			);
			expect(up.statusCode, up.body).toBe(404);
			expect(up.json()).toMatchObject({ code: "no-artifacts" });
			const states = await post(
				"/artifacts/states",
				{ revision: mine.revision, changes: [] },
				other.id,
			);
			expect(states.statusCode).toBe(404);
			expect(states.json()).toMatchObject({ code: "no-artifacts" });
			// Reading stays: and says it can't write.
			const read = await list(other.id);
			expect(read.writable).toBe(false);
		}
	});

	describe("the since view (GET /artifacts?since=<n>)", () => {
		/** Patch set 1 on the PR's head with `v1`, patch set 2 on a pushed one with `v2`. */
		const twoPatchsets = async (v1: string, v2: string) => {
			await startPatchset();
			const one = await attach("report.txt", v1);
			const h2 = pr.moveHead({ "later.txt": "later\n" });
			await startPatchset(h2);
			const two = await attach("report.txt", v2);
			return { one, two };
		};

		it("diffs patch set n's head artifacts against the head's now, with its own numbers", async () => {
			const { one, two } = await twoPatchsets("a\nb\n", "a\nB\nc\n");
			const res = await get("/artifacts?since=1");
			expect(res.statusCode, res.body).toBe(200);
			const since: ArtifactsResponse = res.json();
			expect(since.since).toBe(1);
			const file = since.files.find((f) => f.artifact.since?.side === "head");
			expect(file?.artifact.before?.id).toBe(one.id);
			expect(file?.artifact.after?.id).toBe(two.id);
			expect(since.progress.lines.total).toBe(3);
			const full = await list();
			expect(full.since).toBeNull();
			// The full view: nothing → the head's version, all its lines.
			expect(full.progress.lines.total).toBe(3);
			expect(full.revision).not.toBe(since.revision);
			// Its marks, by its own revision, are its own.
			const key = file?.clusters[0]?.key ?? "";
			const stale = await post("/artifacts/states?since=1", {
				revision: full.revision,
				changes: [{ key, state: "reviewed" }],
			});
			expect(stale.statusCode).toBe(409);
			const marked = await post("/artifacts/states?since=1", {
				revision: since.revision,
				changes: [{ key, state: "reviewed" }],
			});
			expect(marked.statusCode, marked.body).toBe(200);
			expect(marked.json()).toMatchObject({ since: 1 });
			expect(
				(marked.json() as ArtifactsResponse).progress.lines.reviewed,
			).toBeGreaterThan(0);
			expect((await list()).progress.lines.reviewed).toBe(0);
			// A version's bytes through the since view's file.
			const blob = await get(
				`/artifacts/${since.files.indexOf(file as never)}/blob?side=before&version=${one.id}&since=1`,
			);
			expect(blob.statusCode, blob.body).toBe(200);
			expect(blob.body).toBe("a\nb\n");
		});

		it("a version attached after patch set 1 is never carried back into it", async () => {
			await startPatchset();
			const h2 = pr.moveHead({ "later.txt": "later\n" });
			await startPatchset(h2);
			// Attached now, on the new head: it wasn't there at patch set 1.
			const v = await attach("report.txt", "a\n");
			const since: ArtifactsResponse = (await get("/artifacts?since=1")).json();
			const file = since.files[0];
			expect(since.since).toBe(1);
			expect(file?.artifact.since).toMatchObject({ side: "head", old: null });
			expect(file?.artifact.before).toBeNull();
			expect(file?.artifact.after?.id).toBe(v.id);
			expect(file?.status).toBe("added");
		});

		it("a version attached to patch set 1's head after patch set 2 started is not what patch set 1 showed", async () => {
			await startPatchset();
			const h1 = pr.head();
			const seen = await attach("report.txt", "a\n");
			const h2 = pr.moveHead({ "later.txt": "later\n" });
			await startPatchset(h2);
			await attach("report.txt", "b\n");
			// Later, on h1 by name, with the new head's very bytes.
			await attach("report.txt", "b\n", "head", { commit: h1 });
			const since: ArtifactsResponse = (await get("/artifacts?since=1")).json();
			const file = since.files.find((f) => f.artifact.since?.side === "head");
			expect(file?.artifact.before?.id).toBe(seen.id);
			expect(file?.artifact.since?.unchanged).toBe(false);
			expect(since.progress.lines.total).toBe(2);
		});

		it("refuses a since that isn't an earlier patch set of the viewer's", async () => {
			await twoPatchsets("a\n", "b\n");
			expect((await get("/artifacts?since=2")).statusCode).toBe(404);
			expect((await get("/artifacts?since=7")).statusCode).toBe(404);
			expect((await get("/artifacts?since=x")).statusCode).toBe(400);
			expect((await get("/artifacts?since=0")).statusCode).toBe(400);
		});
	});

	it("an error is an error, never an empty list", async () => {
		const session = await registry.get(id);
		if (!session) throw new Error("no session");
		const spy = vi
			.spyOn(session, "artifacts")
			.mockRejectedValue(new Error("git failed"));
		const res = await get("/artifacts");
		expect(res.statusCode).toBe(500);
		expect(res.json()).not.toHaveProperty("files");
		spy.mockRestore();
		// An answer of nothing is an answer: the empty list, with its 0 lines.
		expect(await list()).toMatchObject({ files: [], unplaced: [] });
	});
});
