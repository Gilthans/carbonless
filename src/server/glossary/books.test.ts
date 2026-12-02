import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../../test/git-fixture.js";
import { BOOK_LIMITS } from "../../shared/glossary.js";
import { booksRepoDir, cacheDir, stateDir } from "../paths.js";
import { BookStore, bookRef, booksAt, UnknownBookError } from "./books.js";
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
		const book = await books.create("Ka‮fka\u0007⁦ ", human, "dan");
		expect(book.name).toBe("Kafka");
		const stored = git("log", "-1", "--format=%B", bookRef(book.id));
		expect(stored).toContain('"name":"Kafka"');
		const renamed = await books.rename(
			book.id,
			"<img src=x onerror=alert(1)>‮",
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
});
