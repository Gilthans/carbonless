import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	chaptersGuide,
	defaultReader,
	GUIDE_FILE,
	GUIDE_MAX_BYTES,
} from "./guide.js";

const DEFAULT = readFileSync(new URL("./guide.md", import.meta.url), "utf8");

describe("chaptersGuide (CAR-536)", () => {
	let dir: string;
	let saved: string | undefined;
	const own = () => join(dir, "carbonless", GUIDE_FILE);
	const write = (content: string | Uint8Array) => {
		mkdirSync(join(dir, "carbonless"), { recursive: true });
		writeFileSync(own(), content);
	};
	/** Neither the config folder nor a system error's text reaches the answer. */
	const private_ = (note: string | undefined) => {
		expect(note).toBeDefined();
		expect(note).not.toContain(dir);
		expect(note).not.toMatch(/E[A-Z]{3,}|errno|syscall/);
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-guide-"));
		saved = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = dir;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = saved;
		rmSync(dir, { recursive: true, force: true });
	});

	it("no file: the default", async () => {
		expect(await chaptersGuide()).toEqual({
			guide: DEFAULT,
			source: "default",
		});
	});

	it("the reviewer's file replaces the default", async () => {
		write("# My chapters\n\nTests first.\n");
		expect(await chaptersGuide()).toEqual({
			guide: "# My chapters\n\nTests first.\n",
			source: "own",
		});
	});

	it("an edit shows on the next call", async () => {
		write("one\n");
		expect((await chaptersGuide()).guide).toBe("one\n");
		write("two\n");
		expect((await chaptersGuide()).guide).toBe("two\n");
	});

	it("a file of exactly 64 KiB is the reviewer's", async () => {
		write("a".repeat(GUIDE_MAX_BYTES));
		expect((await chaptersGuide()).source).toBe("own");
	});

	it("a file over 64 KiB: the default and the reason", async () => {
		write("a".repeat(GUIDE_MAX_BYTES + 1));
		const got = await chaptersGuide();
		expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
		expect(got.note).toBe("chapters-guide.md is over 64 KiB");
		private_(got.note);
	});

	it("an empty file: the default and the reason", async () => {
		write("");
		const got = await chaptersGuide();
		expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
		expect(got.note).toBe("chapters-guide.md is empty");
		write(" \n\t\n");
		expect((await chaptersGuide()).note).toBe("chapters-guide.md is empty");
	});

	it("a file of no visible character is empty", async () => {
		write(" \u00a0\u200b\u2060\ufeff\n");
		const got = await chaptersGuide();
		expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
		expect(got.note).toBe("chapters-guide.md is empty");
	});

	it("the limit is in bytes: multi-byte characters up to it are the reviewer's, one byte more is not", async () => {
		write("\u00e9".repeat(GUIDE_MAX_BYTES / 2));
		expect((await chaptersGuide()).source).toBe("own");
		write("\u{1f600}".repeat(GUIDE_MAX_BYTES / 4));
		expect((await chaptersGuide()).source).toBe("own");
		write(`${"\u{1f600}".repeat(GUIDE_MAX_BYTES / 4)}a`);
		expect((await chaptersGuide()).note).toBe(
			"chapters-guide.md is over 64 KiB",
		);
	});

	it("a file of 3 GB is over 64 KiB at once, never read", async () => {
		write("");
		truncateSync(own(), 3 * 1024 ** 3);
		const got = await chaptersGuide();
		expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
		expect(got.note).toBe("chapters-guide.md is over 64 KiB");
	});

	it.skipIf(process.platform === "win32")(
		"a FIFO at that path: the default and the reason at once",
		async () => {
			mkdirSync(join(dir, "carbonless"), { recursive: true });
			execFileSync("mkfifo", [own()]);
			// Read whole, it never answered: no writer ever opens it here.
			const got = await chaptersGuide();
			expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
			expect(got.note).toBe("chapters-guide.md couldn't be read");
			private_(got.note);
		},
	);

	it.skipIf(process.platform === "win32")(
		"a link is followed; a dangling one couldn't be read",
		async () => {
			mkdirSync(join(dir, "carbonless"), { recursive: true });
			const target = join(dir, "dotfiles-guide.md");
			writeFileSync(target, "# Linked\n");
			symlinkSync(target, own());
			expect(await chaptersGuide()).toEqual({
				guide: "# Linked\n",
				source: "own",
			});
			rmSync(target);
			const got = await chaptersGuide();
			expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
			expect(got.note).toBe("chapters-guide.md couldn't be read");
			private_(got.note);
		},
	);

	it("a failed read of the default isn't kept", async () => {
		const path = join(dir, "default.md");
		const read = defaultReader(pathToFileURL(path));
		await expect(read()).rejects.toThrow();
		writeFileSync(path, "# Review chapters\n");
		expect(await read()).toBe("# Review chapters\n");
		// A good read is kept: once per process.
		rmSync(path);
		expect(await read()).toBe("# Review chapters\n");
	});

	it("a file that is not UTF-8: the default and the reason", async () => {
		write(new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x0a]));
		const got = await chaptersGuide();
		expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
		expect(got.note).toBe("chapters-guide.md is not UTF-8 text");
	});

	it("a directory at that path: the default and the reason", async () => {
		mkdirSync(own(), { recursive: true });
		const got = await chaptersGuide();
		expect(got).toMatchObject({ guide: DEFAULT, source: "default" });
		expect(got.note).toBe("chapters-guide.md couldn't be read");
		private_(got.note);
	});

	it("is read from the config folder only, never the working directory", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "crb-guide-cwd-"));
		const was = process.cwd();
		try {
			writeFileSync(join(cwd, GUIDE_FILE), "from the working directory\n");
			process.chdir(cwd);
			expect(await chaptersGuide()).toEqual({
				guide: DEFAULT,
				source: "default",
			});
		} finally {
			process.chdir(was);
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("the default starts with `# Review chapters` and names no skill", () => {
		expect(DEFAULT.startsWith("# Review chapters\n")).toBe(true);
		expect(DEFAULT.split("\n").filter((l) => /\bskill\b/i.test(l))).toEqual([]);
	});
});
