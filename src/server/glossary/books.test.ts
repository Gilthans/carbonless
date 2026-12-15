import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture.js";
import { BOOK_LIMITS } from "../../shared/glossary.js";
import { booksRepoDir, cacheDir, stateDir } from "../paths.js";
import { type CrbEvent, newEvent } from "../review/events.js";
import { RefStore } from "../review/refStore.js";
import {
	BookStore,
	BooksUnavailableError,
	bookRef,
	booksAt,
	UnknownBookError,
} from "./books.js";
import { GlossaryLimitError } from "./store.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const human = { kind: "human" } as const;

let dir: string;
let books: BookStore;

const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: join(dir, "books.git"),
		encoding: "utf8",
		env: testGitEnv(),
	}).trim();

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-books-"));
	books = new BookStore(join(dir, "books.git"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("BookStore", () => {
	it("reads no books before the repo exists, and makes it on the first book", async () => {
		expect((await books.read()).live.size).toBe(0);
		const kafka = await books.create("Kafka", human, "dan");
		expect(kafka).toMatchObject({ name: "Kafka", deleted: false });
		expect(git("for-each-ref", "--format=%(refname)")).toBe(bookRef(kafka.id));
		expect([...(await books.read()).live.keys()]).toEqual([kafka.id]);
	});

	it("name limits and uniqueness", async () => {
		await expect(books.create("   ", human, "dan")).rejects.toThrow(
			GlossaryLimitError,
		);
		await expect(
			books.create("x".repeat(BOOK_LIMITS.name + 1), human, "dan"),
		).rejects.toThrow(/61 characters; the limit is 60/);
		const kafka = await books.create(
			"x".repeat(BOOK_LIMITS.name),
			human,
			"dan",
		);
		expect(kafka.name).toHaveLength(60);
		await books.create("Kafka", human, "dan");
		// Case, width and runs of spaces don't make another name.
		await expect(books.create("  kAFKA ", human, "dan")).rejects.toThrow(
			/already have a book named "Kafka"/,
		);
		const billing = await books.create("Billing", human, "dan");
		await expect(
			books.rename(billing.id, "kafka", human, "dan"),
		).rejects.toThrow(GlossaryLimitError);
		expect(
			(await books.rename(billing.id, "Billing domain", human, "dan")).name,
		).toBe("Billing domain");
		// A deleted book frees its name; its Undo is refused while it is taken.
		await books.delete(billing.id, human, "dan");
		const again = await books.create("Billing domain", human, "dan");
		await expect(books.restore(billing.id, human, "dan")).rejects.toThrow(
			GlossaryLimitError,
		);
		await books.delete(again.id, human, "dan");
		expect((await books.restore(billing.id, human, "dan")).deleted).toBe(false);
		// Unknown ids.
		await expect(
			books.rename("01k9e6m2q8x4v7c3n5b0h1j2zz", "X", human, "dan"),
		).rejects.toThrow(UnknownBookError);
	});

	it("at most 100 books", async () => {
		for (let i = 0; i < BOOK_LIMITS.books; i++)
			await books.create(`Book ${i}`, human, "dan");
		await expect(books.create("One more", human, "dan")).rejects.toThrow(
			/100 books; the limit is 100/,
		);
		const first = [...(await books.read()).live.keys()][0] as string;
		await books.delete(first, human, "dan");
		const last = await books.create("One more", human, "dan");
		// The deleted one's Undo would be a 101st.
		await expect(books.restore(first, human, "dan")).rejects.toThrow(
			GlossaryLimitError,
		);
		expect((await books.read()).live.has(last.id)).toBe(true);
	});

	it("concurrent defines on one book both land", async () => {
		const kafka = await books.create("Kafka", human, "dan");
		// Two servers (two stores on one repo), each its own compare-and-swap.
		const other = new BookStore(join(dir, "books.git"));
		const [a, b] = await Promise.all([
			(await books.glossary(kafka.id, "dan")).define(
				{ term: "Topic", synonyms: [], definition: "A log." },
				human,
			),
			(await other.glossary(kafka.id, "dan")).define(
				{ term: "Partition", synonyms: [], definition: "A slice of a topic." },
				human,
			),
		]);
		const read = (await books.read()).live.get(kafka.id);
		expect([...(read?.folded.live.keys() ?? [])].sort()).toEqual(
			[a.id, b.id].sort(),
		);
	});

	it("bidi and control chars stripped from names", async () => {
		const book = await books.create("Ka\u202Efka\u0007\u2066 ", human, "dan");
		expect(book.name).toBe("Kafka");
		const stored = git("log", "-1", "--format=%B", bookRef(book.id));
		expect(stored).toContain('"name":"Kafka"');
		const renamed = await books.rename(
			book.id,
			"<img src=x onerror=alert(1)>\u202E",
			human,
			"dan",
		);
		// Kept as text (the page and MCP render it as text), bidi gone.
		expect(renamed.name).toBe("<img src=x onerror=alert(1)>");
	});

	it("books.git never pushed", async () => {
		const store = booksAt(booksRepoDir());
		const book = await store.create("Private", human, "dan");
		const repo = booksRepoDir();
		// The user's state, never under the clones' cache.
		expect(relative(stateDir(), repo)).toBe("books.git");
		expect(relative(cacheDir(), repo).startsWith("..")).toBe(true);
		// No remote: nothing to push to or fetch from.
		const remotes = execFileSync("git", ["remote"], {
			cwd: repo,
			encoding: "utf8",
			env: testGitEnv(),
		}).trim();
		expect(remotes).toBe("");
		expect((await store.read()).live.get(book.id)?.name).toBe("Private");
	});

	describe("fix round 1", () => {
		it("names read from a ref are cleaned, and a name left empty isn't a book (S5)", async () => {
			const kafka = await books.create("Kafka", human, "dan");
			const refs = new RefStore(join(dir, "books.git"));
			// Another writer's events (a shared book, CAR-381), not cleaned.
			await refs.appendEvents(
				bookRef(kafka.id),
				"crb: rename",
				[newEvent("book-named", "eve", { name: "Ka\u202efka\nnew" })],
				"eve",
			);
			const odd = "01k9e6m2q8x4v7c3n5b0h1j2tt";
			await refs.appendEvents(
				bookRef(odd),
				"crb: book",
				[newEvent("book-named", "eve", { name: "\u202e\u2066" })],
				"eve",
			);
			const read = await books.read();
			expect(read.live.get(kafka.id)?.name).toBe("Kafka new");
			expect(read.all.has(odd)).toBe(false);
		});

		it("a chapters event with a book event's id doesn't take its place (CAR-536)", async () => {
			for (const forgedFirst of [true, false]) {
				const kafka = await books.create("Kafka", human, "dan");
				const refs = new RefStore(join(dir, "books.git"));
				const rename = newEvent("book-named", "dan", { name: "Kafka Two" });
				const forged = {
					...newEvent("chapter-text", "dan", {
						patchset: "a".repeat(64),
						chapter: "01k9e6m2q8x4v7c3n5b0h1j2tt",
						title: "x",
					}),
					id: rename.id,
					ts: rename.ts - 1,
				} as CrbEvent;
				const order = forgedFirst ? [forged, rename] : [rename, forged];
				for (const e of order) {
					await refs.appendEvents(bookRef(kafka.id), "crb: e", [e], "dan");
				}
				const read = await books.read();
				expect(read.live.get(kafka.id)?.name, `${forgedFirst}`).toBe(
					"Kafka Two",
				);
				await books.delete(kafka.id, human, "dan");
			}
		});

		it("a ref under refs/crb/books/ that isn't a lowercase ULID is no book (S4)", async () => {
			await books.create("Kafka", human, "dan");
			const tip = git(
				"rev-parse",
				"refs/crb/books/".concat(
					[...(await books.read()).live.keys()][0] as string,
				),
			);
			for (const name of ["KAFKA", "x-y"])
				git("update-ref", `refs/crb/books/${name}`, tip);
			const read = await books.read();
			expect(
				[...read.all.keys()].every((id) => /^[0-9a-z]{26}$/.test(id)),
			).toBe(true);
			expect(read.all.size).toBe(1);
		});

		it("This review's names are refused (N2)", async () => {
			for (const name of ["This review", " this REVIEW ", "review"])
				await expect(books.create(name, human, "dan")).rejects.toThrow(
					/This review's name/,
				);
		});

		it("packs the repo's loose objects as writes pile up (S6)", async () => {
			const kept = new BookStore(join(dir, "books.git"), {
				maintainEvery: 2,
				looseLimit: 2,
			});
			await kept.create("One", human, "dan");
			await kept.create("Two", human, "dan");
			await kept.upkeep();
			const stats = git("count-objects", "-v");
			expect(stats).toMatch(/^count: 0$/m);
			expect(stats).toMatch(/^in-pack: [1-9]/m);
		});
	});

	describe("fix round 2", () => {
		it("packs after the write, never inside it (R3)", async () => {
			const kept = new BookStore(join(dir, "books.git"), {
				maintainEvery: 1,
				looseLimit: 1,
			});
			await kept.create("One", human, "dan");
			// written() starts the upkeep and returns at once.
			expect(kept.written()).toBeUndefined();
			await kept.upkeep();
			expect(git("count-objects", "-v")).toMatch(/^count: 0$/m);
		});

		// A mode git can't read: not on Windows, nor for root.
		it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			"a books repo git can't read is BooksUnavailableError, naming no path (R2)",
			async () => {
				await books.create("Kafka", human, "dan");
				const repo = join(dir, "books.git");
				chmodSync(repo, 0o000);
				try {
					const fresh = new BookStore(repo);
					const kept = await books
						.create("Infra", human, "dan")
						.catch((e: unknown) => e as Error);
					expect(kept).toBeInstanceOf(BooksUnavailableError);
					expect((kept as Error).message).not.toContain(dir);
					// A store that never saw the repo reads it as none yet.
					expect((await fresh.read()).live.size).toBe(0);
				} finally {
					chmodSync(repo, 0o755);
				}
			},
		);
	});
});
