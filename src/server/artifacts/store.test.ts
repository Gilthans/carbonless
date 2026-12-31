import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import { ARTIFACT_LIMITS } from "../../shared/artifacts.js";
import { newEvent, serializeCommitMessage } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	ArtifactLimitError,
	ArtifactStore,
	artifactPinRef,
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
			// The ref's owner: every version names who attached it.
			reviewer: "dan",
			shared: false,
		});
		expect(v.agent).toBeUndefined();
		expect(v.id).toMatch(/^[0-9a-z]{26}$/);
		expect(await store.read()).toEqual([v]);
		// The bytes live in the tip's tree at <id>/<path>.
		expect(git("show", `${ref}:${v.id}/notes/a.md`)).toBe("# notes");
	});

	it("attach pins the commit; a ref-less commit survives gc after the branch is force-pushed away", async () => {
		// A PR commit only a branch holds.
		const pr = await refs.commit(null, "pr head", [], "carol");
		git("update-ref", "refs/heads/feature", pr);
		const v = await store.attach({ ...text("a.md"), commit: pr });
		const pin = artifactPinRef(REVIEW, "dan", pr);
		expect(pin).toBe(
			`refs/crb/reviews/${REVIEW}/reviewers/dan/artifact-pins/${pr}`,
		);
		expect(git("rev-parse", pin)).toBe(pr);
		// A second attach to the same commit keeps the pin and works.
		await store.attach({ ...text("b.md"), commit: pr });
		expect(git("rev-parse", pin)).toBe(pr);
		// Force-push away: the branch no longer holds it.
		git("update-ref", "-d", "refs/heads/feature");
		git("reflog", "expire", "--expire=now", "--all");
		git("gc", "--prune=now", "-q");
		expect(git("cat-file", "-t", pr)).toBe("commit");
		expect((await store.read()).map((x) => x.id)).toContain(v.id);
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
		"a\u202Eb",
		"a\u2066b",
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
		// The reviewer's agent, by name, as attached and as read back.
		expect(v).toMatchObject({ reviewer: "dan", agent: "fake-acp" });
		expect(await store.read()).toEqual([v]);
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

	it("read ignores an event whose blob is missing", async () => {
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
		// A real blob of the repo, but not in the tree at <id>/<path>.
		await forge({});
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

	describe("write validation (RefStore.commit)", () => {
		const attached = (
			over: Record<string, unknown>,
			by: "human" | "ai" | "auto" = "human",
		) =>
			newEvent(
				"artifact-attached",
				"dan",
				{
					commit,
					side: "head",
					path: "a.md",
					blob: "b".repeat(40),
					mediaType: "text/markdown",
					size: 1,
					...over,
				},
				by,
			);
		it.each([
			["a path with ..", { path: "../x" }],
			["a path over the length limit", { path: "x".repeat(5000) }],
			["a bidi path", { path: "a\u202eb" }],
			["a media type outside the allow-list", { mediaType: "text/html" }],
			[
				"a size over the per-file limit",
				{ size: ARTIFACT_LIMITS.fileBytes + 1 },
			],
			["a negative size", { size: -1 }],
		])("refuses %s", async (_name, over) => {
			await expect(
				refs.commit(null, "x", [attached(over)], "dan"),
			).rejects.toThrow(/invalid artifact-attached/);
		});
		it("refuses by auto, and ai without an agent", async () => {
			await expect(
				refs.commit(null, "x", [attached({}, "auto")], "dan"),
			).rejects.toThrow(/artifact-attached/);
			await expect(
				refs.commit(null, "x", [attached({}, "ai")], "dan"),
			).rejects.toThrow(/artifact-attached/);
			const removed = newEvent(
				"artifact-removed",
				"dan",
				{ version: "01k9e6m2q8x4v7c3n5b0h1j2zz" },
				"auto",
			);
			await expect(refs.commit(null, "x", [removed], "dan")).rejects.toThrow(
				/artifact-removed/,
			);
		});
		it("accepts a valid event", async () => {
			await expect(
				refs.commit(null, "x", [attached({})], "dan"),
			).resolves.toMatch(/^[0-9a-f]{40}$/);
		});
	});

	describe("read ignores an event written past validation", () => {
		const gitIn = (input: Uint8Array | string, ...args: string[]) =>
			execFileSync("git", args, {
				cwd: repo,
				encoding: "utf8",
				input: Buffer.from(input),
				env: testGitEnv(),
			}).trim();
		/** An attach commit built by hand (no validateForWrite), tree holding `content` at `<id>/<name>`. */
		const raw = async (
			over: Record<string, unknown>,
			content: Uint8Array,
			treeName = "forged.md",
		) => {
			const e = newEvent("artifact-attached", "dan", {
				commit,
				side: "head",
				path: "forged.md",
				blob: "",
				mediaType: "text/markdown",
				size: content.byteLength,
				...over,
			});
			const blob = gitIn(content, "hash-object", "-w", "--stdin");
			const event = { ...e, blob: (over.blob as string) ?? blob };
			const dir = gitIn(`100644 blob ${blob}\t${treeName}\0`, "mktree", "-z");
			const root = gitIn(`040000 tree ${dir}\t${e.id}\0`, "mktree", "-z");
			const oid = await refs.commitMessage(
				await refs.tip(ref),
				serializeCommitMessage("raw", [event as never]),
				"dan",
				root,
			);
			await refs.transaction([
				{ ref, newOid: oid, oldOid: await refs.tip(ref) },
			]);
			return e.id;
		};
		it("keeps a well-formed hand-built event (control)", async () => {
			const id = await raw({}, bytes("ok"));
			expect((await store.read()).map((v) => v.id)).toEqual([id]);
		});
		it.each([
			["a bidi path", { path: "a\u202eb.md" }, "a\u202eb.md"],
			[
				"a path over the length limit",
				{ path: `${"x".repeat(300)}.md` },
				`${"x".repeat(300)}.md`,
			],
			[
				"a media type outside the allow-list",
				{ mediaType: "text/html" },
				"forged.md",
			],
		])("%s", async (_name, over, treeName) => {
			await raw(over, bytes("ok"), treeName);
			expect(await store.read()).toEqual([]);
		});
		it("an oversize file", async () => {
			await raw({}, new Uint8Array(ARTIFACT_LIMITS.fileBytes + 1));
			expect(await store.read()).toEqual([]);
		});
		it("a path with ..", async () => {
			await raw({ path: "../x" }, bytes("ok"));
			expect(await store.read()).toEqual([]);
		});
	});
});

describe("ArtifactStore imports from GitHub (CAR-575)", () => {
	const origin = (number: number, version: number, over = {}) => ({
		source: "github" as const,
		number,
		creator: "octo",
		version,
		actor: "octo",
		at: `2026-12-15T10:0${version}:00Z`,
		name: "Report",
		type: "generic" as const,
		commit: null,
		...over,
	});
	const item = (
		number: number,
		version: number,
		content = `v${version}\n`,
		over: Record<string, unknown> = {},
	) => ({
		path: "github/octo/Report.md",
		content: bytes(content),
		mediaType: "text/markdown",
		commit,
		origin: origin(number, version),
		...over,
	});

	it("writes versions by 'auto' with their origin, oldest first, as one commit, and reads them back shared", async () => {
		const { added, refused } = await store.importVersions([
			item(1, 1),
			item(1, 2),
		]);
		expect(refused).toEqual([]);
		expect(added.map((v) => v.origin?.version)).toEqual([1, 2]);
		const read = await store.read();
		expect(read).toEqual(added);
		expect(read[0]).toMatchObject({
			attacher: "auto",
			side: "head",
			shared: true,
			reviewer: "dan",
		});
		// In order: the second is newer.
		expect(Date.parse(read[1]?.at ?? "")).toBeGreaterThan(
			Date.parse(read[0]?.at ?? ""),
		);
		// One commit for the pair, bytes in the tree like an attach's.
		expect(git("rev-list", "--count", ref)).toBe("1");
		expect(git("show", `${ref}:${read[1]?.id}/github/octo/Report.md`)).toBe(
			"v2",
		);
		// The commit is pinned.
		expect(git("rev-parse", artifactPinRef(REVIEW, "dan", commit))).toBe(
			commit,
		);
	});

	it("refuses versions past the per-review import count, said with why, the first ones kept", async () => {
		const limits = ARTIFACT_LIMITS as unknown as Record<string, number>;
		const was = limits.importTotal as number;
		limits.importTotal = 2;
		try {
			const { added, refused } = await store.importVersions([
				item(1, 1),
				item(1, 2),
				item(1, 3),
			]);
			expect(added.map((v) => v.origin?.version)).toEqual([1, 2]);
			expect(refused.map((r) => [r.item.origin.version, r.reason])).toEqual([
				[3, "Over the import version limit"],
			]);
			// A repeat of a held one still writes nothing; a new one is refused.
			const again = await store.importVersions([item(1, 2), item(2, 1)]);
			expect(again.added).toEqual([]);
			expect(again.refused).toHaveLength(1);
		} finally {
			limits.importTotal = was;
		}
	});

	it("tells which commits imports were pinned on because GitHub named them (importState)", async () => {
		await store.importVersions([
			item(1, 1, "a\n", { origin: origin(1, 1, { commit }) }),
			item(1, 2),
		]);
		const state = await store.importState();
		// v1 names the commit it sits on; v2 is a head fallback (null commit).
		expect([...state.claimedPins]).toEqual([commit]);
		expect(state.keys.size).toBe(2);
	});

	it("is idempotent by (number, version): a version is never added twice", async () => {
		await store.importVersions([item(1, 1)]);
		const again = await store.importVersions([item(1, 1), item(1, 2)]);
		expect(again.added.map((v) => v.origin?.version)).toEqual([2]);
		const none = await store.importVersions([item(1, 1), item(1, 2)]);
		expect(none.added).toEqual([]);
		expect((await store.read()).map((v) => v.origin?.version)).toEqual([1, 2]);
		expect(git("rev-list", "--count", ref)).toBe("2");
		// Duplicates inside one call too.
		const dup = await store.importVersions([item(2, 1), item(2, 1)]);
		expect(dup.added).toHaveLength(1);
	});

	it("a removed import is not brought back", async () => {
		const { added } = await store.importVersions([item(1, 1)]);
		await store.remove(added[0]?.id ?? "");
		expect(await store.read()).toEqual([]);
		const again = await store.importVersions([item(1, 1)]);
		expect(again.added).toEqual([]);
		expect((await store.importState()).keys).toEqual(new Set(["1:1"]));
	});

	it("reports its keys, bytes and each artifact's newest version time", async () => {
		await store.importVersions([
			item(1, 1, "aa"),
			item(1, 2, "bbb"),
			item(2, 1, "c"),
		]);
		const state = await store.importState();
		expect(state.keys).toEqual(new Set(["1:1", "1:2", "2:1"]));
		expect(state.bytes).toBe(6);
		expect(state.newestAt.get(1)).toBe("2026-12-15T10:02:00Z");
		expect(state.newestAt.get(2)).toBe("2026-12-15T10:01:00Z");
	});

	it("refuses an item the way an attach is refused, naming why, and writes the rest", async () => {
		const { added, refused } = await store.importVersions([
			item(1, 1, "ok\n"),
			item(2, 1, "x", { path: "../evil.md" }),
			item(3, 1, "x", { mediaType: "text/html" }),
			item(4, 1, "x", { commit: "1".repeat(40) }),
			item(5, 1, "a\u0000b"),
			item(6, 1, "x", {
				content: new Uint8Array(ARTIFACT_LIMITS.fileBytes + 1),
			}),
		]);
		expect(added.map((v) => v.origin?.number)).toEqual([1]);
		expect(refused.map((r) => [r.item.origin.number, r.reason])).toEqual([
			[2, "Name can't be a path"],
			[3, "Type not allowed"],
			[4, "Unknown commit"],
			[5, "Not text"],
			[6, "Over 5 MiB"],
		]);
	});

	it("imports have a room of their own: they never take the reviewer's, nor it theirs", async () => {
		const big = new Uint8Array(ARTIFACT_LIMITS.fileBytes);
		big.fill(97);
		// Fill the import room.
		let n = 0;
		while ((n + 1) * big.length <= ARTIFACT_LIMITS.importBytes) {
			n++;
			const r = await store.importVersions([
				item(n, 1, "", { content: big, origin: origin(n, 1) }),
			]);
			expect(r.refused).toEqual([]);
		}
		const over = await store.importVersions([
			item(n + 1, 1, "", { content: big, origin: origin(n + 1, 1) }),
		]);
		expect(over.refused.map((r) => r.reason)).toEqual([
			"Over the import limit",
		]);
		// The reviewer's whole review cap is still theirs.
		for (let i = 0; i < ARTIFACT_LIMITS.reviewBytes / big.length; i++) {
			await store.attach({
				...text(`mine-${i}.txt`),
				mediaType: "text/plain",
				content: big,
			});
		}
		const read = await store.read();
		expect(read.filter((v) => !v.origin)).toHaveLength(
			ARTIFACT_LIMITS.reviewBytes / big.length,
		);
		expect(read.filter((v) => v.origin)).toHaveLength(n);
	});

	describe("reading", () => {
		/** An attach commit built by hand (no validateForWrite). */
		const forge = async (
			extra: Record<string, unknown>,
			by: "auto" | "human",
		) => {
			const content = bytes("forged\n");
			const gitIn = (input: string | Uint8Array, ...args: string[]) =>
				execFileSync("git", args, {
					cwd: repo,
					input: Buffer.from(input),
					encoding: "utf8",
					env: testGitEnv(),
				}).trim();
			const e = newEvent(
				"artifact-attached",
				"dan",
				{
					commit,
					side: "head",
					path: "github/x/Forged.md",
					blob: "",
					mediaType: "text/markdown",
					size: content.byteLength,
					...extra,
				},
				by,
			);
			const blob = gitIn(content, "hash-object", "-w", "--stdin");
			const event = { ...e, blob };
			const dir = gitIn(`100644 blob ${blob}\tForged.md\0`, "mktree", "-z");
			const x = gitIn(`040000 tree ${dir}\tx\0`, "mktree", "-z");
			const gh = gitIn(`040000 tree ${x}\tgithub\0`, "mktree", "-z");
			const root = gitIn(`040000 tree ${gh}\t${e.id}\0`, "mktree", "-z");
			const oid = await refs.commitMessage(
				await refs.tip(ref),
				serializeCommitMessage("raw", [event as never]),
				"dan",
				root,
			);
			await refs.transaction([
				{ ref, newOid: oid, oldOid: await refs.tip(ref) },
			]);
		};
		it("keeps a well-formed import (control)", async () => {
			await forge({ origin: origin(9, 1) }, "auto");
			expect((await store.read()).map((v) => v.origin?.number)).toEqual([9]);
		});
		it.each([
			["an import by a human", { origin: origin(9, 1) }, "human"],
			["an attach by auto with no origin", {}, "auto"],
			[
				"an origin with a bidi creator",
				{ origin: origin(9, 1, { creator: "o\u202ec" }) },
				"auto",
			],
			["an origin with a bad number", { origin: origin(0, 1) }, "auto"],
			["an origin that is not an object", { origin: "github" }, "auto"],
		] as const)("drops %s", async (_name, extra, by) => {
			await forge(extra, by);
			expect(await store.read()).toEqual([]);
		});
	});

	describe("sync links (CAR-613)", () => {
		it("folds each path's toggle and each name's number, the latest winning", async () => {
			expect(await store.links()).toEqual({
				paths: new Map(),
				numbers: new Map(),
				names: new Set(),
				assets: new Map(),
			});
			await store.setSync("perf/a.md", true, "perf - a.md");
			await store.link("perf - a.md", 3);
			await store.setSync("perf/a.md", false, "perf - a.md");
			// Deleted on GitHub and pushed again: a new number.
			await store.link("perf - a.md", 7);
			const links = await store.links();
			expect(links.paths).toEqual(
				new Map([["perf/a.md", { on: false, name: "perf - a.md" }]]),
			);
			expect(links.numbers).toEqual(new Map([["perf - a.md", 7]]));
			// Off or on, the names stay the viewer's (never imported).
			expect(links.names).toEqual(
				new Set(["perf - a.md", "perf - a - base.md"]),
			);
		});

		it("writes nothing when nothing changes", async () => {
			await store.setSync("a.md", true, "a.md");
			await store.link("a.md", 1);
			const tip = await refs.tip(ref);
			await store.setSync("a.md", true, "a.md");
			await store.link("a.md", 1);
			expect(await refs.tip(ref)).toBe(tip);
		});

		it("refuses an unsafe path or a name GitHub wouldn't take", async () => {
			await expect(store.setSync("../a.md", true, "a.md")).rejects.toThrow(
				ArtifactLimitError,
			);
			await expect(store.setSync("a.md", true, "a/b.md")).rejects.toThrow(
				ArtifactLimitError,
			);
			await expect(store.link(" a.md", 1)).rejects.toThrow(ArtifactLimitError);
			await expect(store.link("a.md", 0)).rejects.toThrow(ArtifactLimitError);
		});

		it("only the reviewer turns a sync on, and only crb links a number: forged events are dropped on read", async () => {
			const forged = async (event: object) => {
				const oid = await refs.commitMessage(
					await refs.tip(ref),
					serializeCommitMessage("raw", [event as never]),
					"dan",
				);
				await refs.transaction([
					{ ref, newOid: oid, oldOid: await refs.tip(ref) },
				]);
			};
			const sync = newEvent("artifact-sync", "dan", {
				path: "a.md",
				on: true,
				name: "a.md",
			});
			const linked = newEvent(
				"artifact-linked",
				"dan",
				{ name: "a.md", number: 2 },
				"auto",
			);
			// An agent's toggle, a human's link, a bad name, a bad number.
			await forged({ ...sync, by: "ai" });
			await forged({ ...sync, by: "auto" });
			await forged({ ...linked, by: "human" });
			await forged({ ...sync, id: "01k9e6m2q8x4v7c3n5b0h1j2a1", name: "a/b" });
			await forged({ ...linked, id: "01k9e6m2q8x4v7c3n5b0h1j2a2", number: -1 });
			expect(await store.links()).toEqual({
				paths: new Map(),
				numbers: new Map(),
				names: new Set(),
				assets: new Map(),
			});
			// The well-formed ones count (control).
			await forged(sync);
			await forged(linked);
			const links = await store.links();
			expect(links.paths.get("a.md")).toEqual({ on: true, name: "a.md" });
			expect(links.numbers.get("a.md")).toBe(2);
			// A version left out (CAR-651): crb's only, two positive whole numbers.
			const left = newEvent(
				"artifact-left-out",
				"dan",
				{ number: 2, version: 3 },
				"auto",
			);
			await forged({ ...left, by: "human" });
			await forged({ ...left, by: "ai" });
			await forged({ ...left, number: 0 });
			await forged({ ...left, number: "2" });
			await forged({ ...left, version: -1 });
			await forged({ ...left, version: 1.5 });
			const leftOut = async () =>
				(await refs.readEventsAt(ref)).events.filter(
					(e) => e.type === "artifact-left-out",
				);
			expect(await leftOut()).toEqual([]);
			await forged(left);
			expect(await leftOut()).toMatchObject([{ number: 2, version: 3 }]);
		});

		it("links leave the versions as they are", async () => {
			const v = await store.attach(text("a.md"));
			await store.setSync("a.md", true, "a.md");
			await store.link("a.md", 1);
			expect(await store.read()).toEqual([v]);
		});
	});
});
