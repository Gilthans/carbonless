import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readNotesDir } from "./extension-notes.mjs";

let dir: string;
const url = () => pathToFileURL(`${dir}/`);
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "crb-ext-notes-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const file = (version: string, text = "Opens the PR.") => ({
	version,
	date: null,
	notes: [{ id: "CAR-370", kind: "new", prs: [], text }],
	none: [],
});
const put = (name: string, body: unknown) =>
	writeFile(
		join(dir, name),
		typeof body === "string" ? body : JSON.stringify(body),
	);

describe("extension-notes", () => {
	it("gives the files newest first", async () => {
		await put("0.2.0.json", file("0.2.0"));
		await put("0.10.0.json", file("0.10.0"));
		await put("0.1.0.json", file("0.1.0"));
		await put(".gitkeep", "");
		expect((await readNotesDir(url())).map((f) => f.version)).toEqual([
			"0.10.0",
			"0.2.0",
			"0.1.0",
		]);
	});

	it("gives [] without a folder", async () => {
		await rm(dir, { recursive: true });
		expect(await readNotesDir(url())).toEqual([]);
	});

	it("fails on a file the strict reader refuses", async () => {
		await put("0.2.0.json", file("0.2.0", "<b>bold</b>"));
		await expect(readNotesDir(url())).rejects.toThrow(
			/extension\/release-notes\/0\.2\.0\.json: notes\[0\]/,
		);
	});

	it("fails on a file that isn't JSON", async () => {
		await put("0.2.0.json", "{nope");
		await expect(readNotesDir(url())).rejects.toThrow(/not JSON/);
	});

	it("fails on a file named for another version", async () => {
		await put("0.2.0.json", file("0.3.0"));
		await expect(readNotesDir(url())).rejects.toThrow(/its version is 0\.3\.0/);
	});

	it("the repo's own notes pass", async () => {
		const notes = await readNotesDir(
			new URL("../extension/release-notes/", import.meta.url),
		);
		expect(notes.length).toBeGreaterThan(0);
	});
});
