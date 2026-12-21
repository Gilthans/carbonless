import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monotonicFactory } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBareRepo,
	GIT_TEST_TIMEOUTS,
	testGitEnv,
} from "../../../test/git-fixture.js";
import { BOOK_LIMITS } from "../../shared/glossary.js";
import { newEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	BookStore,
	BooksUnavailableError,
	bookRef,
	UnknownBookError,
} from "./books.js";
import { REVIEW_BOOK, ReviewGlossary, THIS_REVIEW } from "./compose.js";
import {
	GlossaryLimitError,
	GlossaryStore,
	type StoredEntry,
	UnknownGlossaryEntryError,
} from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW_A = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const REVIEW_B = "01k9e6m2q8x4v7c3n5b0h1j2t7";
const human = { kind: "human" } as const;
const agent = { name: "fake-acp", version: "1.0.0", via: "mcp" as const };
const ai = { kind: "ai", agent } as const;
const ulid = monotonicFactory();

let repo: { path: string; cleanup: () => void };
let dir: string;
let books: BookStore;
let a: ReviewGlossary;
let b: ReviewGlossary;

beforeEach(() => {
	repo = createBareRepo();
	dir = mkdtempSync(join(tmpdir(), "crb-books-"));
	books = new BookStore(join(dir, "books.git"));
	const refs = new RefStore(repo.path);
	a = new ReviewGlossary(
		new GlossaryStore(refs, REVIEW_A, "dan"),
		books,
		"dan",
	);
	b = new ReviewGlossary(
		new GlossaryStore(refs, REVIEW_B, "dan"),
		books,
		"dan",
	);
});
afterEach(() => {
	repo.cleanup();
	rmSync(dir, { recursive: true, force: true });
});

const def = (
	g: ReviewGlossary,
	term: string,
	more: {
		books?: string[];
		id?: string;
		definition?: string;
		synonyms?: string[];
	} = {},
	by: typeof human | typeof ai = human,
) =>
	g.define(
		{
			term,
			synonyms: more.synonyms ?? [],
			definition: more.definition ?? `${term} means things`,
			...(more.id ? { id: more.id } : {}),
			...(more.books ? { books: more.books } : {}),
		},
		by,
	);
const ids = (books: { id: string }[]) => books.map((x) => x.id);

describe("ReviewGlossary", () => {
	it("a new entry goes to This review; with books, to them, and they're added to the review", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const own = await def(a, "Shard");
		expect(own.books).toEqual([THIS_REVIEW]);
		const topic = await def(a, "Topic", { books: [kafka.id] });
		expect(topic.books).toEqual([{ id: kafka.id, name: "Kafka" }]);
		const read = await a.read();
		expect(read.books).toEqual([
			{ id: kafka.id, name: "Kafka", count: 1, state: "ok" },
		]);
		expect(read.entries.map((e) => e.term)).toEqual(["Shard", "Topic"]);
		// The review's own ref never holds the book's entry.
		expect(
			(await a.review.readWithRevision()).entries.map((e) => e.term),
		).toEqual(["Shard"]);
		await expect(
			def(a, "Lag", { books: ["01k9e6m2q8x4v7c3n5b0h1j2zz"] }),
		).rejects.toThrow(UnknownBookError);
	});

	it("merges an entry by id across books, latest define wins", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const infra = await books.create("Infra", human, "dan");
		const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
		expect(ids(topic.books)).toEqual([kafka.id, infra.id]);
		// An edit from review B (which uses neither) reaches both books.
		const edited = await def(b, "Topic", { id: topic.id, definition: "New." });
		expect(edited.definition).toBe("New.");
		const read = await a.read();
		expect(read.entries).toHaveLength(1);
		expect(read.entries[0]).toMatchObject({ id: topic.id, definition: "New." });
		for (const id of [kafka.id, infra.id]) {
			const entries = (
				await (await books.glossary(id, "dan")).readWithRevision()
			).entries;
			expect(entries[0]?.definition).toBe("New.");
		}
	});

	it("partial fan-out heals on read", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const infra = await books.create("Infra", human, "dan");
		const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
		// An edit that reached Infra only (Kafka's write failed).
		const infraStore = await books.glossary(infra.id, "dan");
		await infraStore.adopt(
			{ ...topic, definition: "Fixed in one." },
			undefined,
			human,
		);
		const read = await a.read();
		expect(read.entries).toHaveLength(1);
		expect(read.entries[0]).toMatchObject({
			id: topic.id,
			definition: "Fixed in one.",
		});
		expect(ids(read.entries[0]?.books ?? [])).toEqual([kafka.id, infra.id]);
		// A move whose delete out of This review failed: one entry, both places.
		const shard = await def(a, "Shard");
		await (await books.glossary(kafka.id, "dan")).adopt(
			shard,
			undefined,
			human,
		);
		const both = (await a.read()).entries.filter((e) => e.id === shard.id);
		expect(both).toHaveLength(1);
		expect(ids(both[0]?.books ?? [])).toEqual([REVIEW_BOOK, kafka.id]);
	});

	it("This review wins a clash, then books in added order", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const infra = await books.create("Infra", human, "dan");
		const inInfra = await def(b, "Worker", {
			books: [infra.id],
			definition: "infra",
		});
		const inKafka = await def(b, "worker", {
			books: [kafka.id],
			definition: "kafka",
		});
		await a.addBook(kafka.id, human);
		await a.addBook(infra.id, human);
		let read = await a.read();
		expect(read.books.map((x) => x.id)).toEqual([kafka.id, infra.id]);
		expect(read.entries.map((e) => e.id)).toEqual([inKafka.id]);
		// Re-adding Kafka puts it last: Infra now wins.
		await a.removeBook(kafka.id, human);
		await a.addBook(kafka.id, human);
		read = await a.read();
		expect(read.entries.map((e) => e.id)).toEqual([inInfra.id]);
		// This review beats every book.
		const own = await def(a, "WORKER", { definition: "mine" });
		read = await a.read();
		expect(read.entries.map((e) => e.id)).toEqual([own.id]);
		expect(read.hidden.map((e) => e.id).sort()).toEqual(
			[inInfra.id, inKafka.id].sort(),
		);
	});

	it("hidden entries name their winner", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const theirs = await def(a, "Consumer", {
			books: [kafka.id],
			synonyms: ["reader"],
		});
		const mine = await def(a, "Reader");
		const read = await a.read();
		expect(read.entries.map((e) => e.id)).toEqual([mine.id]);
		expect(read.hidden).toEqual([{ ...theirs, behind: mine.id }]);
	});

	it("over 2000 drops the lowest-precedence book's extras and reports dropped", async () => {
		await def(a, "Own");
		// 500 + 500 + 500 + 499 + the one of This review: exactly 2,000.
		const made: string[] = [];
		for (const [n, count] of [500, 500, 500, 499, 500].entries()) {
			const book = await books.create(`B${n}`, human, "dan");
			made.push(book.id);
			await fill(book.id, n, count);
		}
		for (const id of made.slice(0, 4)) await a.addBook(id, human);
		expect((await a.read()).entries).toHaveLength(BOOK_LIMITS.perReview);
		// Adding the fifth book is refused, and so is a new entry.
		await expect(a.addBook(made[4] as string, human)).rejects.toThrow(
			/2500 entries; the limit is 2000/,
		);
		await expect(def(a, "One more")).rejects.toThrow(GlossaryLimitError);
		// Growth from elsewhere: review B files a term into the last book.
		await def(b, "Zeta extra", { books: [made[3] as string] });
		const read = await a.read();
		expect(read.entries).toHaveLength(BOOK_LIMITS.perReview);
		expect(read.books.map((x) => x.dropped)).toEqual([
			undefined,
			undefined,
			undefined,
			1,
		]);
		expect(read.entries.some((e) => e.term === "Own")).toBe(true);
	});

	it("filing moves out of This review", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const mine = await def(a, "Topic", {}, ai);
		const filed = await a.file(mine.id, kafka.id, human);
		expect(filed).toMatchObject({
			id: mine.id,
			by: "ai",
			books: [{ id: kafka.id, name: "Kafka" }],
		});
		expect((await a.review.readWithRevision()).entries).toEqual([]);
		expect((await a.read()).books.map((x) => x.id)).toEqual([kafka.id]);
		// Another review adding the book sees it, the agent's still.
		await b.addBook(kafka.id, human);
		expect((await b.read()).entries).toEqual([filed]);
	});

	it("unfiling the last book moves back to This review", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const infra = await books.create("Infra", human, "dan");
		const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
		await b.addBook(kafka.id, human);
		let e = await a.unfile(topic.id, kafka.id, human);
		expect(ids(e.books)).toEqual([infra.id]);
		// B used it through Kafka only: gone there.
		expect((await b.read()).entries).toEqual([]);
		e = await a.unfile(topic.id, infra.id, human);
		expect(e.books).toEqual([THIS_REVIEW]);
		expect(
			(await a.review.readWithRevision()).entries.map((x) => x.id),
		).toEqual([topic.id]);
		// Unfiling from This review when it is the only place is a no-op.
		expect((await a.unfile(topic.id, REVIEW_BOOK, human)).books).toEqual([
			THIS_REVIEW,
		]);
	});

	it("delete removes from every book; restore brings back to the same books", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const infra = await books.create("Infra", human, "dan");
		const topic = await def(a, "Topic", { books: [kafka.id, infra.id] }, ai);
		await b.addBook(infra.id, human);
		await a.delete(topic.id, human);
		expect((await a.read()).entries).toEqual([]);
		expect((await b.read()).entries).toEqual([]);
		// A second delete writes nothing.
		await a.delete(topic.id, human);
		const back = await a.define(
			{
				id: topic.id,
				term: topic.term,
				synonyms: topic.synonyms,
				definition: topic.definition,
				restore: true,
				books: [kafka.id, infra.id],
			},
			human,
		);
		expect(back).toEqual(topic);
		expect((await b.read()).entries).toEqual([
			{
				...topic,
				books: [
					{ id: infra.id, name: "Infra" },
					{ id: kafka.id, name: "Kafka" },
				],
			},
		]);
	});

	it("deleted book reads as absent from a review", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		await def(a, "Topic", { books: [kafka.id] });
		const before = (await a.read()).revision;
		await books.delete(kafka.id, human, "dan");
		const read = await a.read();
		expect(read.books).toEqual([]);
		expect(read.entries).toEqual([]);
		expect(read.revision).not.toBe(before);
		expect(await a.revision()).toBe(read.revision);
		// A ref gone altogether (removed by hand) reads the same.
		await books.restore(kafka.id, human, "dan");
		expect((await a.read()).entries).toHaveLength(1);
		execFileSync("git", ["update-ref", "-d", bookRef(kafka.id)], {
			cwd: join(dir, "books.git"),
			env: testGitEnv(),
		});
		expect((await a.read()).entries).toEqual([]);
	});

	it("a book whose read fails shows as an error and adds no entries", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		await def(a, "Topic", { books: [kafka.id] });
		await def(a, "Shard");
		// A fresh store (no cached fold) over a book whose first commit is gone.
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: join(dir, "books.git"),
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		const root = git("rev-list", "--max-parents=0", bookRef(kafka.id));
		unlinkSync(
			join(dir, "books.git", "objects", root.slice(0, 2), root.slice(2)),
		);
		const fresh = new ReviewGlossary(
			a.review,
			new BookStore(join(dir, "books.git")),
			"dan",
		);
		const read = await fresh.read();
		expect(read.books).toEqual([
			{ id: kafka.id, name: "Book", count: 0, state: "error" },
		]);
		expect(read.entries.map((e) => e.term)).toEqual(["Shard"]);
	});

	it("edit fans out to books this review doesn't use", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		const infra = await books.create("Infra", human, "dan");
		const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
		await a.removeBook(infra.id, human);
		// The chips still name both books (it is in both).
		const shown = (await a.read()).entries[0];
		expect(ids(shown?.books ?? [])).toEqual([kafka.id, infra.id]);
		await a.addSynonym(topic.id, "subject", "c1");
		await def(a, "Topic", {
			id: topic.id,
			definition: "Edited.",
			synonyms: ["subject"],
		});
		const inInfra = (
			await (await books.glossary(infra.id, "dan")).readWithRevision()
		).entries[0] as StoredEntry;
		expect(inInfra).toMatchObject({
			definition: "Edited.",
			synonyms: ["subject"],
		});
		// And the revision moves with a used book's edit from elsewhere.
		const rev = await a.revision();
		await def(b, "Topic", { id: topic.id, definition: "From B." });
		expect(await a.revision()).not.toBe(rev);
	});

	describe("fix round 1", () => {
		it("a plain edit, file and unfile add no book to the review but the one named (B1)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			const infra = await books.create("Infra", human, "dan");
			const ops = await books.create("Ops", human, "dan");
			const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
			await b.addBook(kafka.id, human);
			// A plain edit from B (which uses Kafka only) reaches Infra, but B
			// doesn't start using Infra.
			await def(b, "Topic", { id: topic.id, definition: "From B." });
			expect(await b.usedBooks()).toEqual([kafka.id]);
			await b.addSynonym(topic.id, "subject", "s1");
			expect(await b.usedBooks()).toEqual([kafka.id]);
			// file adds only the book filed into; unfile adds nothing.
			await b.file(topic.id, ops.id, human);
			expect(await b.usedBooks()).toEqual([kafka.id, ops.id]);
			await b.removeBook(ops.id, human);
			await b.unfile(topic.id, ops.id, human);
			expect(await b.usedBooks()).toEqual([kafka.id]);
		});

		it("adding a book through define, file or restore keeps the 2,000 cap (B2)", async () => {
			const own = await def(a, "Own");
			await def(a, "Own two");
			const made: string[] = [];
			// X (the last) has room for one more term of its own.
			for (const [n, count] of [500, 500, 500, 499].entries()) {
				const book = await books.create(`B${n}`, human, "dan");
				made.push(book.id);
				await fill(book.id, n, count);
			}
			for (const id of made.slice(0, 3)) await a.addBook(id, human);
			const x = made[3] as string;
			// 1,502 shown: X's 499 would make 2,001 (2,002 with a new entry).
			await expect(def(a, "New", { books: [x] })).rejects.toThrow(
				/2002 entries; the limit is 2000/,
			);
			await expect(a.file(own.id, x, human)).rejects.toThrow(
				/2001 entries; the limit is 2000/,
			);
			await a.delete(own.id, human);
			await expect(
				a.define(
					{
						id: own.id,
						term: own.term,
						synonyms: own.synonyms,
						definition: own.definition,
						restore: true,
						books: [x],
					},
					human,
				),
				// An Undo adds no book to the review (so no cap applies): X never
				// held Own, so there is nothing there to restore.
			).rejects.toThrow(UnknownGlossaryEntryError);
			// Nothing was written: X unused, Own still deleted, in no book.
			expect(await a.usedBooks()).toEqual(made.slice(0, 3));
			const read = await a.read();
			expect(read.entries.some((e) => e.id === own.id)).toBe(false);
			const inX = (await books.read()).live.get(x);
			expect(inX?.folded.known.has(own.id)).toBe(false);
		});

		it("a filing whose book add fails leaves the entry in This review (B3)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			const mine = await def(a, "Topic");
			const spy = vi
				.spyOn(a.review, "addBook")
				.mockRejectedValueOnce(new Error("git broke"));
			await expect(a.file(mine.id, kafka.id, human)).rejects.toThrow(
				"git broke",
			);
			spy.mockRestore();
			expect((await a.read()).entries.map((e) => e.id)).toEqual([mine.id]);
			expect(
				(await a.review.readWithRevision()).entries.map((e) => e.id),
			).toEqual([mine.id]);
		});

		it("an edit any holding book would refuse is refused before any write (S1)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			const ops = await books.create("Ops", human, "dan");
			const lag = await def(a, "Lag", { books: [kafka.id, ops.id] });
			await def(a, "Delay", { books: [ops.id] });
			const before = await books.tips([kafka.id, ops.id]);
			await expect(a.addSynonym(lag.id, "Delay", "x1")).rejects.toThrow(
				/already a term or synonym of "Delay"/,
			);
			await expect(
				def(a, "Lag", { id: lag.id, synonyms: ["delay"] }),
			).rejects.toThrow(GlossaryLimitError);
			await expect(
				def(a, "Delay", { id: lag.id, books: [kafka.id, ops.id] }),
			).rejects.toThrow(GlossaryLimitError);
			expect(await books.tips([kafka.id, ops.id])).toEqual(before);
		});

		it("file and unfile leave a deleted book's copy, so its Undo keeps the entry (S2)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			const infra = await books.create("Infra", human, "dan");
			const ops = await books.create("Ops", human, "dan");
			const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
			await books.delete(infra.id, human, "dan");
			await a.file(topic.id, ops.id, human);
			await a.unfile(topic.id, kafka.id, human);
			await books.restore(infra.id, human, "dan");
			const read = await books.read();
			expect(read.live.get(infra.id)?.folded.live.has(topic.id)).toBe(true);
			expect(read.live.get(kafka.id)?.folded.live.has(topic.id)).toBe(false);
		});

		it("a review with no books never reads the books repo; a broken one fails only its books (S3)", async () => {
			await def(a, "Own");
			const read = vi.spyOn(books, "read");
			const tips = vi.spyOn(books, "tips");
			expect((await a.read()).entries.map((e) => e.term)).toEqual(["Own"]);
			await a.revision();
			expect(read).not.toHaveBeenCalled();
			expect(tips).not.toHaveBeenCalled();
			read.mockRestore();
			tips.mockRestore();
			const kafka = await books.create("Kafka", human, "dan");
			await def(b, "Topic", { books: [kafka.id] });
			await a.addBook(kafka.id, human);
			const broken = vi
				.spyOn(books, "read")
				.mockRejectedValue(new Error("books.git unreadable"));
			const out = await a.read();
			expect(out.entries.map((e) => e.term)).toEqual(["Own"]);
			expect(out.books).toEqual([
				{ id: kafka.id, name: "Kafka", count: 0, state: "error" },
			]);
			// A write that needs the books is refused; This review's own new entry isn't.
			await expect(def(a, "Lag", { books: [kafka.id] })).rejects.toThrow(
				BooksUnavailableError,
			);
			expect((await def(a, "Mine")).books).toEqual([THIS_REVIEW]);
			broken.mockRestore();
		});
	});

	describe("fix round 2", () => {
		it("deleting an entry leaves a deleted book's copy, so the book's Undo keeps it (R1)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			const infra = await books.create("Infra", human, "dan");
			const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
			await books.delete(infra.id, human, "dan");
			await a.delete(topic.id, human);
			await a.define(
				{
					id: topic.id,
					term: topic.term,
					synonyms: topic.synonyms,
					definition: topic.definition,
					restore: true,
					books: [kafka.id],
				},
				human,
			);
			await books.restore(infra.id, human, "dan");
			const read = await books.read();
			expect(read.live.get(infra.id)?.folded.live.has(topic.id)).toBe(true);
			expect(read.live.get(kafka.id)?.folded.live.has(topic.id)).toBe(true);
		});

		it("with the books repo broken, This review's entries are still edited and deleted; the error names no path (R2)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			await a.addBook(kafka.id, human);
			const own = await def(a, "Own");
			const broken = vi
				.spyOn(books, "read")
				.mockRejectedValue(
					new Error("cannot change to '/secret/place/books.git'"),
				);
			expect(
				await def(a, "Own", { id: own.id, definition: "Edited." }),
			).toMatchObject({ definition: "Edited." });
			expect(await a.addSynonym(own.id, "mine", "r2")).toMatchObject({
				synonyms: ["mine"],
			});
			expect(await a.removeSynonym(own.id, "mine", "r3")).toMatchObject({
				synonyms: [],
			});
			await a.delete(own.id, human);
			expect((await a.read()).entries).toEqual([]);
			const refused = await def(a, "Lag", { books: [kafka.id] }).catch(
				(e: unknown) => e as Error,
			);
			expect(refused).toBeInstanceOf(BooksUnavailableError);
			expect((refused as Error).message).not.toContain("/secret");
			await expect(a.file(own.id, kafka.id, human)).rejects.toThrow(
				BooksUnavailableError,
			);
			broken.mockRestore();
		});

		it("an Undo of a delete restores to the same books and adds none to the review (fix round 3)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			const infra = await books.create("Infra", human, "dan");
			const topic = await def(a, "Topic", { books: [kafka.id, infra.id] });
			await a.removeBook(infra.id, human);
			expect(await a.usedBooks()).toEqual([kafka.id]);
			await a.delete(topic.id, human);
			const back = await a.define(
				{
					id: topic.id,
					term: topic.term,
					synonyms: topic.synonyms,
					definition: topic.definition,
					restore: true,
					books: [kafka.id, infra.id],
				},
				human,
			);
			expect(ids(back.books)).toEqual([kafka.id, infra.id]);
			expect(await a.usedBooks()).toEqual([kafka.id]);
			const read = await books.read();
			for (const id of [kafka.id, infra.id])
				expect(read.live.get(id)?.folded.live.has(topic.id)).toBe(true);
		});

		it("usedBooks is a copy (R5)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			await a.addBook(kafka.id, human);
			(await a.usedBooks()).push("x");
			expect(await a.usedBooks()).toEqual([kafka.id]);
		});

		it("filing an entry this review doesn't show counts it against the 2,000 (R6)", async () => {
			const other = await books.create("Other", human, "dan");
			const far = await def(b, "Far", { books: [other.id] });
			await def(a, "Own");
			const made: string[] = [];
			for (const [n, count] of [500, 500, 500, 499].entries()) {
				const book = await books.create(`B${n}`, human, "dan");
				made.push(book.id);
				await fill(book.id, n, count);
				await a.addBook(book.id, human);
			}
			// 2,000 shown; Far (in Other, unused here) filed into B3 would be 2,001.
			expect((await a.read()).entries).toHaveLength(2000);
			await expect(a.file(far.id, made[3] as string, human)).rejects.toThrow(
				/2001 entries; the limit is 2000/,
			);
		});

		it("book ids that aren't lowercase ULIDs never reach a ref name (S4)", async () => {
			for (const bad of ["../x", "-x", "KAFKA", "01K9E6M2Q8X4V7C3N5B0H1J2T6"]) {
				await expect(books.glossary(bad, "dan")).rejects.toThrow(
					UnknownBookError,
				);
				await expect(a.removeBook(bad, human)).rejects.toThrow(
					UnknownBookError,
				);
				await expect(a.review.addBook(bad, human)).rejects.toThrow(
					/Invalid book id/,
				);
				await expect(a.addBook(bad, human)).rejects.toThrow(UnknownBookError);
			}
			const refs = execFileSync(
				"git",
				["for-each-ref", "--format=%(refname)"],
				{ cwd: repo.path, encoding: "utf8", env: testGitEnv() },
			).trim();
			expect(refs).toBe("");
		});
	});
});

/** `count` entries in book `id`, in one commit. */
async function fill(id: string, n: number, count: number) {
	const events = Array.from({ length: count }, (_, i) =>
		newEvent(
			"glossary-defined",
			"dan",
			{
				entry: ulid().toLowerCase(),
				term: `b${n} term ${i}`,
				synonyms: [],
				definition: "",
			},
			"human",
		),
	);
	await new RefStore(join(dir, "books.git")).appendEvents(
		bookRef(id),
		"crb: fill",
		events,
		"dan",
	);
}
