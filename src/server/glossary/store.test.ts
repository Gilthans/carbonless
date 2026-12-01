import { execFileSync } from "node:child_process";
import { monotonicFactory } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import { GLOSSARY_LIMITS } from "../../shared/glossary.js";
import { type CrbEvent, newEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	foldGlossary,
	GlossaryClientIdError,
	GlossaryLimitError,
	GlossaryRestoreContentError,
	GlossaryRestoreError,
	GlossaryStore,
	glossaryRef,
	UnknownGlossaryEntryError,
} from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const ref = glossaryRef(REVIEW, "dan");
const agent = { name: "fake-acp", version: "1.0.0", via: "mcp" as const };
const human = { kind: "human" } as const;
const ai = { kind: "ai", agent } as const;
const ulid = monotonicFactory();
const MISSING = "01k9e6m2q8x4v7c3n5b0h1j2zz";

let repo: string;
let cleanup: () => void;
let refs: RefStore;
let store: GlossaryStore;

const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();
const commits = () => {
	try {
		return Number(git("rev-list", "--count", ref));
	} catch {
		return 0;
	}
};

beforeEach(() => {
	({ path: repo, cleanup } = createBareRepo());
	refs = new RefStore(repo);
	store = new GlossaryStore(refs, REVIEW, "dan");
});
afterEach(() => cleanup());

const def = (term: string, more: { synonyms?: string[]; id?: string } = {}) =>
	store.define(
		{
			term,
			synonyms: more.synonyms ?? [],
			definition: `${term} means things`,
			...(more.id ? { id: more.id } : {}),
		},
		human,
	);

describe("GlossaryStore", () => {
	it("define, then read it back at the ref's tip", async () => {
		expect(await store.readWithRevision()).toEqual({
			entries: [],
			revision: "",
		});
		const e = await store.define(
			{
				term: "EnrichmentWorker",
				synonyms: ["enricher"],
				definition: "Attaches Roles.",
				clientId: "c1",
			},
			human,
		);
		expect(e).toEqual({
			id: expect.stringMatching(/^[0-9a-hjkmnp-tv-z]{26}$/),
			term: "EnrichmentWorker",
			synonyms: ["enricher"],
			definition: "Attaches Roles.",
			by: "human",
		});
		const read = await store.readWithRevision();
		expect(read.entries).toEqual([e]);
		expect(read.revision).toBe(git("rev-parse", ref));
		expect(await store.revision()).toBe(read.revision);
		// Never pushed: the ref is under the reviewer's own path.
		expect(ref).toBe(`refs/crb/reviews/${REVIEW}/reviewers/dan/glossary`);
	});

	it("entries read A–Z by term, case-insensitive", async () => {
		await def("shard");
		await def("Backfill");
		await def("entity");
		expect((await store.readWithRevision()).entries.map((e) => e.term)).toEqual(
			["Backfill", "entity", "shard"],
		);
	});

	it("the agent's define names its agent; a human define takes it over and back", async () => {
		const a = await store.define(
			{ term: "Role", synonyms: [], definition: "by ai" },
			ai,
		);
		expect(a.by).toBe("ai");
		const events = await refs.readEvents(ref);
		expect(events[0]).toMatchObject({ by: "ai", agent });
		const h = await store.define(
			{ id: a.id, term: "Role", synonyms: [], definition: "by me" },
			human,
		);
		expect(h).toMatchObject({ id: a.id, by: "human", definition: "by me" });
		const back = await store.define(
			{ id: a.id, term: "Role", synonyms: [], definition: "by ai again" },
			ai,
		);
		expect(back.by).toBe("ai");
		expect((await store.readWithRevision()).entries).toEqual([back]);
	});

	it("synonyms add and remove in order; a missing one writes nothing", async () => {
		const e = await def("EnrichmentWorker");
		expect((await store.addSynonym(e.id, "enricher", "s1")).synonyms).toEqual([
			"enricher",
		]);
		expect(
			(await store.addSynonym(e.id, "enrichment job", "s2")).synonyms,
		).toEqual(["enricher", "enrichment job"]);
		expect((await store.removeSynonym(e.id, "ENRICHER")).synonyms).toEqual([
			"enrichment job",
		]);
		const { revision } = await store.readWithRevision();
		expect((await store.removeSynonym(e.id, "nope")).synonyms).toEqual([
			"enrichment job",
		]);
		// Its own spelling again, or the term, writes nothing either.
		await store.addSynonym(e.id, "enrichment_job");
		await store.addSynonym(e.id, "enrichment worker");
		expect((await store.readWithRevision()).revision).toBe(revision);
	});

	it("delete hides the entry; a define on its id brings it back", async () => {
		const e = await def("Shard", { synonyms: ["piece"] });
		await store.delete(e.id, human);
		expect((await store.readWithRevision()).entries).toEqual([]);
		// Twice: nothing more to write.
		const n = commits();
		await store.delete(e.id, human);
		expect(commits()).toBe(n);
		const back = await store.define(
			{ id: e.id, term: "Shard", synonyms: [], definition: "new words" },
			ai,
		);
		expect(back).toMatchObject({ id: e.id, definition: "new words", by: "ai" });
		expect((await store.readWithRevision()).entries).toEqual([back]);
	});

	it("a restore (the reviewer's Undo) brings a deleted entry back with its author; refused unless deleted", async () => {
		const e = await store.define(
			{ term: "Shard", synonyms: ["piece"], definition: "A slice." },
			ai,
		);
		await expect(
			store.define(
				{
					id: e.id,
					term: "Shard",
					synonyms: [],
					definition: "x",
					restore: true,
				},
				human,
			),
		).rejects.toBeInstanceOf(GlossaryRestoreError);
		await store.delete(e.id, human);
		const n = commits();
		const back = await store.define(
			{
				id: e.id,
				term: "Shard",
				synonyms: ["piece"],
				definition: "A slice.",
				restore: true,
				clientId: "undo-1",
			},
			human,
		);
		expect(back).toEqual(e);
		expect(commits()).toBe(n + 1);
		expect((await store.readWithRevision()).entries).toEqual([e]);
		expect((await refs.readEvents(ref)).at(-1)).toMatchObject({
			type: "glossary-defined",
			by: "human",
			restore: true,
		});
		// A restore brings back what was deleted, nothing else.
		await store.delete(e.id, human);
		await expect(
			store.define(
				{
					id: e.id,
					term: "Shard",
					synonyms: ["piece"],
					definition: "Other words.",
					restore: true,
				},
				human,
			),
		).rejects.toBeInstanceOf(GlossaryRestoreContentError);
		await store.define(
			{
				id: e.id,
				term: "Shard",
				synonyms: ["piece"],
				definition: "A slice.",
				restore: true,
			},
			human,
		);
		// The agent never restores; nor does a define without an id.
		await store.delete(e.id, human);
		await expect(
			store.define(
				{
					id: e.id,
					term: "Shard",
					synonyms: [],
					definition: "",
					restore: true,
				},
				ai,
			),
		).rejects.toBeInstanceOf(GlossaryRestoreError);
		await expect(
			store.define(
				{ term: "Other", synonyms: [], definition: "", restore: true },
				human,
			),
		).rejects.toBeInstanceOf(GlossaryRestoreError);
	});

	it("the agent may delete; its event names its agent", async () => {
		const e = await def("Shard");
		await store.delete(e.id, ai);
		const events = await refs.readEvents(ref);
		expect(events.at(-1)).toMatchObject({
			type: "glossary-deleted",
			by: "ai",
			agent,
		});
	});

	it("refuses each limit, naming it; nothing written", async () => {
		const ok = { term: "Role", synonyms: [] as string[], definition: "" };
		const cases = [
			[{ ...ok, term: "x".repeat(101) }, "100"],
			[
				{ ...ok, synonyms: Array.from({ length: 21 }, (_, i) => `s${i}`) },
				"20",
			],
			[{ ...ok, definition: "d".repeat(2001) }, "2000"],
			[{ ...ok, term: "  " }, "100"],
		] as const;
		for (const [input, limit] of cases) {
			const err = await store
				.define({ ...input, synonyms: [...input.synonyms] }, human)
				.catch((e) => e);
			expect(err).toBeInstanceOf(GlossaryLimitError);
			expect(err.message).toContain(limit);
		}
		expect(commits()).toBe(0);
	});

	it("refuses a 501st live entry; a deleted one makes room", async () => {
		// Seeded as one commit: 500 defines through the store would each be a git write.
		const events = Array.from({ length: GLOSSARY_LIMITS.entries }, (_, i) =>
			newEvent(
				"glossary-defined",
				"dan",
				{
					entry: ulid().toLowerCase(),
					term: `term${i}`,
					synonyms: [],
					definition: "",
				},
				"human",
				1000 + i,
			),
		);
		await refs.appendEvents(ref, "seed", events, "dan");
		expect((await store.readWithRevision()).entries).toHaveLength(500);
		const n = commits();
		const err = await def("one more").catch((e) => e);
		expect(err).toBeInstanceOf(GlossaryLimitError);
		expect(err.message).toContain("500");
		expect(commits()).toBe(n);
		await store.delete(events[0]?.entry as string, human);
		await def("one more");
		expect((await store.readWithRevision()).entries).toHaveLength(500);
	});

	it("refuses a name another live entry claims, naming it", async () => {
		const ew = await def("EnrichmentWorker");
		const err = await def("Enricher", {
			synonyms: ["enrichment_worker"],
		}).catch((e) => e);
		expect(err).toBeInstanceOf(GlossaryLimitError);
		expect(err.message).toContain("EnrichmentWorker");
		const shard = await def("Shard");
		const syn = await store
			.addSynonym(shard.id, "Enrichment Worker")
			.catch((e) => e);
		expect(syn).toBeInstanceOf(GlossaryLimitError);
		// A deleted entry's names are free.
		await store.delete(ew.id, human);
		expect(
			(await def("Enricher", { synonyms: ["enrichment_worker"] })).synonyms,
		).toEqual(["enrichment_worker"]);
	});

	it("an unknown id is UnknownGlossaryEntryError", async () => {
		for (const call of [
			() => store.addSynonym(MISSING, "x"),
			() => store.removeSynonym(MISSING, "x"),
			() => store.delete(MISSING, human),
			() => def("Role", { id: MISSING }),
			() => store.delete("not-an-id", human),
		]) {
			await expect(call()).rejects.toBeInstanceOf(UnknownGlossaryEntryError);
		}
		// A synonym on a deleted entry: unknown too (not live).
		const e = await def("Shard");
		await store.delete(e.id, human);
		await expect(store.addSynonym(e.id, "piece")).rejects.toBeInstanceOf(
			UnknownGlossaryEntryError,
		);
	});

	it("a human clientId seen before writes nothing, even from a fresh store", async () => {
		const input = {
			term: "Role",
			synonyms: [],
			definition: "",
			clientId: "c7",
		};
		const a = await store.define(input, human);
		const b = await store.define(input, human);
		const c = await new GlossaryStore(refs, REVIEW, "dan").define(input, human);
		expect(b).toEqual(a);
		expect(c).toEqual(a);
		expect(commits()).toBe(1);
	});

	it("a clientId reused for another entry is refused, nothing written", async () => {
		const a = await store.define(
			{ term: "Role", synonyms: [], definition: "", clientId: "c8" },
			human,
		);
		const b = await def("Shard");
		const n = commits();
		for (const call of [
			() =>
				store.define(
					{
						id: b.id,
						term: "Shard",
						synonyms: [],
						definition: "x",
						clientId: "c8",
					},
					human,
				),
			() => store.addSynonym(b.id, "piece", "c8"),
			() => store.removeSynonym(b.id, "piece", "c8"),
		]) {
			await expect(call()).rejects.toBeInstanceOf(GlossaryClientIdError);
		}
		expect(commits()).toBe(n);
		// Its own entry, by id or without one: the resend it is.
		expect(
			await store.define(
				{
					id: a.id,
					term: "Role",
					synonyms: [],
					definition: "",
					clientId: "c8",
				},
				human,
			),
		).toEqual(a);
		expect(commits()).toBe(n);
	});

	it("bidi controls are stripped and line separators break nothing", async () => {
		const e = await store.define(
			{
				term: "Role\u202eMap\u2066",
				synonyms: ["a\u2028b", "\u202ax\u202c"],
				definition: "one\u2029two \u2067three\u2069",
			},
			human,
		);
		expect(e).toMatchObject({
			term: "RoleMap",
			synonyms: ["a b", "x"],
			definition: "one\ntwo three",
		});
		// The agent's input is cleaned the same way.
		const a = await store.define(
			{ term: "\u202dShard", synonyms: [], definition: "\u202e!" },
			ai,
		);
		expect(a).toMatchObject({ term: "Shard", definition: "!" });
	});

	it("names are cleaned: control characters out, repeats dropped", async () => {
		const e = await store.define(
			{
				term: "  Role\u0007Map ",
				synonyms: ["role map", "rm", "RM", "role_map"],
				definition: "line one\r\nline\u0000 two",
			},
			human,
		);
		expect(e).toMatchObject({
			term: "Role Map",
			synonyms: ["rm"],
			definition: "line one\nline two",
		});
	});

	it("two stores writing at once both land; the later define wins", async () => {
		const e = await def("Role");
		const other = new GlossaryStore(refs, REVIEW, "dan");
		await Promise.all([
			store.define(
				{ id: e.id, term: "Role", synonyms: [], definition: "mine" },
				human,
			),
			other.define(
				{ id: e.id, term: "Role", synonyms: [], definition: "agent's" },
				ai,
			),
		]);
		const events = (await refs.readEvents(ref)).filter(
			(x) => x.type === "glossary-defined",
		);
		expect(events).toHaveLength(3);
		const latest = events.reduce((a, b) =>
			b.ts > a.ts || (b.ts === a.ts && b.id > a.id) ? b : a,
		);
		const [entry] = (await store.readWithRevision()).entries;
		expect(entry?.definition).toBe(
			latest.type === "glossary-defined" ? latest.definition : "",
		);
	});
});

describe("foldGlossary", () => {
	const at = (ts: number) => ts;
	const id = (n: number) =>
		`01k9e6m2q8x4v7c3n5b0h1j2${String(n).padStart(2, "0")}`;
	const defined = (
		entry: string,
		term: string,
		ts: number,
		synonyms: string[] = [],
	) =>
		newEvent(
			"glossary-defined",
			"dan",
			{ entry, term, synonyms, definition: "" },
			"human",
			at(ts),
		);

	it("synonym events apply on top of the latest define, in order", () => {
		const e = id(1);
		const events = [
			defined(e, "Role", 1, ["a"]),
			newEvent(
				"glossary-synonym-added",
				"dan",
				{ entry: e, synonym: "b" },
				"human",
				2,
			),
			newEvent(
				"glossary-synonym-removed",
				"dan",
				{ entry: e, synonym: "a" },
				"human",
				3,
			),
		];
		expect(foldGlossary(events)[0]?.synonyms).toEqual(["b"]);
		// A define after them sets the whole list again.
		expect(
			foldGlossary([...events, defined(e, "Role", 4, ["c"])])[0]?.synonyms,
		).toEqual(["c"]);
	});

	it("a restore keeps the deleted entry's last author; one of a live or unknown entry is dropped", () => {
		const e = id(5);
		const aiDefine = newEvent(
			"glossary-defined",
			"dan",
			{
				entry: e,
				term: "Shard",
				synonyms: [],
				definition: "",
				agent: { name: "a", version: "1", via: "mcp" as const },
			},
			"ai",
			1,
		);
		const restore = (ts: number, entry = e, definition = "") =>
			newEvent(
				"glossary-defined",
				"dan",
				{
					entry,
					term: "Shard",
					synonyms: [],
					definition,
					restore: true,
				},
				"human",
				ts,
			);
		const deleted = newEvent(
			"glossary-deleted",
			"dan",
			{ entry: e },
			"human",
			2,
		);
		expect(foldGlossary([aiDefine, deleted, restore(3)])).toEqual([
			{ id: e, term: "Shard", synonyms: [], definition: "", by: "ai" },
		]);
		// Other text than was deleted: the reviewer's words, not the agent's.
		expect(foldGlossary([aiDefine, deleted, restore(3, e, "changed")])).toEqual(
			[
				{
					id: e,
					term: "Shard",
					synonyms: [],
					definition: "changed",
					by: "human",
				},
			],
		);
		// Live: the restore is dropped (the agent's words stay as they were).
		expect(foldGlossary([aiDefine, restore(3, e, "back")])[0]?.definition).toBe(
			"",
		);
		// Never defined: nothing to restore.
		expect(foldGlossary([restore(3, id(6))])).toEqual([]);
	});

	it("events for an entry never defined are dropped", () => {
		expect(
			foldGlossary([
				newEvent(
					"glossary-synonym-added",
					"dan",
					{ entry: id(2), synonym: "b" },
					"human",
					1,
				),
				newEvent("glossary-deleted", "dan", { entry: id(2) }, "human", 2),
			]),
		).toEqual([]);
	});

	it("a define claiming another live entry's name is dropped on read", () => {
		expect(
			foldGlossary([
				defined(id(1), "Role", 1),
				defined(id(2), "Other", 2, ["ROLE"]),
			]).map((e) => e.term),
		).toEqual(["Role"]);
	});

	it("a name freed by a removed synonym, a redefine or a delete can be claimed again", () => {
		const remove = newEvent(
			"glossary-synonym-removed",
			"dan",
			{ entry: id(1), synonym: "hat" },
			"human",
			2,
		);
		const names = (events: CrbEvent[]) =>
			foldGlossary(events).map((e) => [e.term, ...e.synonyms]);
		expect(
			names([
				defined(id(1), "Role", 1, ["hat"]),
				remove,
				defined(id(2), "Hat", 3),
			]),
		).toEqual([["Hat"], ["Role"]]);
		expect(
			names([
				defined(id(1), "Role", 1, ["hat"]),
				defined(id(1), "Role", 2),
				defined(id(2), "Hat", 3),
			]),
		).toEqual([["Hat"], ["Role"]]);
		expect(
			names([
				defined(id(1), "Role", 1),
				newEvent("glossary-deleted", "dan", { entry: id(1) }, "human", 2),
				defined(id(2), "role", 3),
			]),
		).toEqual([["role"]]);
		// An entry keeps its own names across its redefines.
		expect(
			names([
				defined(id(1), "Role", 1, ["hat"]),
				defined(id(1), "Role", 2, ["hat", "cap"]),
			]),
		).toEqual([["Role", "hat", "cap"]]);
	});

	it("drops on read what the writer refuses: a 21st synonym, a synonym onto another entry's name, a 501st entry", () => {
		const e = id(1);
		const twenty = Array.from({ length: 20 }, (_, i) => `s${i}`);
		const add = (entry: string, synonym: string, ts: number) =>
			newEvent(
				"glossary-synonym-added",
				"dan",
				{ entry, synonym },
				"human",
				ts,
			);
		expect(
			foldGlossary([defined(e, "Role", 1, twenty), add(e, "extra", 2)])[0]
				?.synonyms,
		).toEqual(twenty);
		expect(
			foldGlossary([
				defined(id(1), "Role", 1),
				defined(id(2), "Shard", 2),
				add(id(2), "role", 3),
			]).find((x) => x.term === "Shard")?.synonyms,
		).toEqual([]);
		const many = Array.from({ length: 501 }, (_, i) =>
			defined(ulid().toLowerCase(), `term${i}`, 10 + i),
		);
		const folded = foldGlossary(many);
		expect(folded).toHaveLength(500);
		expect(folded.some((x) => x.term === "term500")).toBe(false);
	});

	it("duplicate event ids fold once", () => {
		const e = id(1);
		const add = newEvent(
			"glossary-synonym-added",
			"dan",
			{ entry: e, synonym: "b" },
			"human",
			2,
		);
		const remove = newEvent(
			"glossary-synonym-removed",
			"dan",
			{ entry: e, synonym: "b" },
			"human",
			3,
		);
		expect(
			foldGlossary([defined(e, "Role", 1), add, remove, add])[0]?.synonyms,
		).toEqual([]);
	});
});
