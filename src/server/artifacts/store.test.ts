import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import { ARTIFACT_LIMITS } from "../../shared/artifacts.js";
import { newEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	ArtifactLimitError,
	ArtifactStore,
	artifactsRef,
	UnknownArtifactVersionError,
} from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const ref = artifactsRef(REVIEW, "dan");

let repo: string;
let cleanup: () => void;
let refs: RefStore;
let store: ArtifactStore;
let commit: string;

const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (path: string, content = "# notes\n") => ({
	commit,
	side: "head" as const,
	path,
	content: bytes(content),
	mediaType: "text/markdown",
});

beforeEach(async () => {
	({ path: repo, cleanup } = createBareRepo());
	refs = new RefStore(repo);
	store = new ArtifactStore(refs, REVIEW, "dan");
	// Any commit of the repo to pin to.
	commit = await refs.commit(null, "base", [], "dan");
});
afterEach(() => cleanup());

describe("ArtifactStore", () => {
	it("attaches and reads a version", async () => {
		expect(await store.read()).toEqual([]);
		const v = await store.attach(text("notes/a.md"));
		expect(v).toMatchObject({
			commit,
			side: "head",
			path: "notes/a.md",
			mediaType: "text/markdown",
			size: 8,
			attacher: "human",
			shared: false,
		});
		expect(v.id).toMatch(/^[0-9a-z]{26}$/);
		expect(await store.read()).toEqual([v]);
		// The bytes live in the tip's tree at <id>/<path>.
		expect(git("show", `${ref}:${v.id}/notes/a.md`)).toBe("# notes");
	});

	it("re-attach adds a version, keeps the old", async () => {
		const a = await store.attach(text("a.md", "one"));
		const b = await store.attach(text("a.md", "two"));
		const all = await store.read();
		expect(all.map((v) => v.id)).toEqual([a.id, b.id]);
		expect(git("show", `${ref}:${a.id}/a.md`)).toBe("one");
		expect(git("show", `${ref}:${b.id}/a.md`)).toBe("two");
	});

	it("keeps binary content intact", async () => {
		const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 10, 13]);
		const v = await store.attach({
			...text("p.png"),
			content: png,
			mediaType: "image/png",
		});
		const out = execFileSync("git", ["cat-file", "blob", v.blob], {
			cwd: repo,
			env: testGitEnv(),
		});
		expect([...out]).toEqual([...png]);
	});

	it.each([
		"../x",
		"a/../x",
		"/x",
		"-x",
		"",
		"a//b",
		"a/./b",
		".git/config",
		"a\\b",
		"a\u0000b",
		"a\nb",
		"a‮b",
		"a⁦b",
		"x".repeat(ARTIFACT_LIMITS.pathLength + 1),
		`${"x".repeat(ARTIFACT_LIMITS.segmentLength + 1)}`,
	])("rejects the path %j", async (path) => {
		await expect(store.attach(text(path))).rejects.toBeInstanceOf(
			ArtifactLimitError,
		);
		expect(await store.read()).toEqual([]);
	});

	it("an agent's attach and remove are by ai and name the agent", async () => {
		const agent = { name: "fake-acp", version: "1.0.0", via: "mcp" as const };
		const v = await store.attach(text("a.md"), { kind: "ai" as const, agent });
		expect(v.attacher).toBe("ai");
		await store.remove(v.id, { kind: "ai" as const, agent });
		expect((await refs.readEvents(ref)).map((e) => e.by)).toEqual(["ai", "ai"]);
	});

	it("rejects HTML and unknown media types", async () => {
		for (const mediaType of ["text/html", "application/x-sh", "image/x-foo"])
			await expect(
				store.attach({ ...text("a.md"), mediaType }),
			).rejects.toBeInstanceOf(ArtifactLimitError);
	});

	it("rejects a commit the repository doesn't hold", async () => {
		await expect(
			store.attach({ ...text("a.md"), commit: "1".repeat(40) }),
		).rejects.toBeInstanceOf(ArtifactLimitError);
	});

	it("rejects a file over the per-file limit", async () => {
		await expect(
			store.attach({
				...text("big.txt"),
				mediaType: "text/plain",
				content: new Uint8Array(ARTIFACT_LIMITS.fileBytes + 1),
			}),
		).rejects.toBeInstanceOf(ArtifactLimitError);
		expect(await refs.tip(ref)).toBeNull();
	});

	it("read ignores an event whose blob is missing or oversize", async () => {
		const good = await store.attach(text("good.md", "ok"));
		const forge = async (over: Record<string, unknown>) => {
			const e = newEvent("artifact-attached", "dan", {
				commit,
				side: "head",
				path: "forged.md",
				blob: good.blob,
				mediaType: "text/markdown",
				size: 2,
				...over,
			});
			// Written as a bare event: the tree holds nothing for it.
			await refs.appendBuilt(ref, "dan", () => ({
				summary: "forged",
				events: [e],
				files: new Map(),
			}));
		};
		// Missing: a real blob of the repo, but not in the tree at <id>/<path>.
		await forge({});
		// Oversize: a size over the limit in the event.
		await forge({ size: ARTIFACT_LIMITS.fileBytes + 1 }).catch(() => {});
		expect((await store.read()).map((v) => v.id)).toEqual([good.id]);
	});

	it("read ignores an event naming another blob than its tree holds", async () => {
		const good = await store.attach(text("good.md", "ok"));
		const other = await refs.writeBlob("secret");
		const e = newEvent("artifact-attached", "dan", {
			commit,
			side: "head",
			path: "good.md",
			blob: other,
			mediaType: "text/markdown",
			size: 6,
		});
		// Its id's directory doesn't exist in the tree.
		await refs.appendBuilt(ref, "dan", () => ({
			summary: "forged",
			events: [e],
			files: new Map(),
		}));
		expect((await store.read()).map((v) => v.id)).toEqual([good.id]);
	});

	it("remove is a new event and the version stays in history", async () => {
		const v = await store.attach(text("a.md"));
		await store.remove(v.id);
		expect(await store.read()).toEqual([]);
		// Both events are in the ref's history, and the blob is still in the tree.
		expect((await refs.readEvents(ref)).map((e) => e.type)).toEqual([
			"artifact-attached",
			"artifact-removed",
		]);
		expect(git("rev-list", "--count", ref)).toBe("2");
		expect(git("show", `${ref}:${v.id}/a.md`)).toBe("# notes");
		// Removing again writes nothing.
		await store.remove(v.id);
		expect(git("rev-list", "--count", ref)).toBe("2");
	});

	it("remove of an unknown id throws", async () => {
		await expect(
			store.remove("01k9e6m2q8x4v7c3n5b0h1j2zz"),
		).rejects.toBeInstanceOf(UnknownArtifactVersionError);
	});

	it("refuses a review over its total limit", async () => {
		const chunk = new Uint8Array(ARTIFACT_LIMITS.fileBytes);
		const n = Math.floor(ARTIFACT_LIMITS.reviewBytes / chunk.length);
		for (let i = 0; i < n; i++)
			await store.attach({
				...text(`f${i}.txt`),
				mediaType: "text/plain",
				content: chunk,
			});
		await expect(
			store.attach({
				...text("more.txt"),
				mediaType: "text/plain",
				content: bytes("x"),
			}),
		).rejects.toBeInstanceOf(ArtifactLimitError);
	});
});
