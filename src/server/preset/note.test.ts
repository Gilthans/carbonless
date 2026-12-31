import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DroppedMark } from "../../shared/preset/file.js";
import { NOTE_MAX, readPresetNote, writePresetNote } from "./note.js";

const ID = "01hz0000000000000000000000";
let dir: string;
let saved: string | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "crb-note-"));
	saved = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = dir;
});
afterEach(() => {
	if (saved === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = saved;
	rmSync(dir, { recursive: true, force: true });
});

const d = (i: number): DroppedMark => ({
	patchset: 1,
	file: "a.txt",
	line: `l${i}`,
	why: "no changed line",
});

describe("preset notes", () => {
	it("round-trips per reviewer, others kept", async () => {
		expect(await readPresetNote(ID, "dan")).toBeNull();
		await writePresetNote(ID, "dan", { dropped: [d(1)] });
		await writePresetNote(ID, "bob", { dropped: [] });
		expect(await readPresetNote(ID, "dan")).toEqual({ dropped: [d(1)] });
		expect(await readPresetNote(ID, "bob")).toEqual({ dropped: [] });
	});

	it("keeps a dropped triage as one, however many marks dropped", async () => {
		const triage: DroppedMark = {
			triage: true,
			patchset: 2,
			file: null,
			line: null,
			why: "value 1: source 1: no check",
		};
		await writePresetNote(ID, "dan", { dropped: [d(1), triage] });
		expect((await readPresetNote(ID, "dan"))?.dropped).toEqual([d(1), triage]);
		await writePresetNote(ID, "dan", {
			dropped: [...Array.from({ length: 250 }, (_, i) => d(i)), triage],
		});
		const kept = (await readPresetNote(ID, "dan"))?.dropped;
		expect(kept).toHaveLength(NOTE_MAX);
		expect(kept).toContainEqual(triage);
	});

	it("shows a dropped mark's hidden characters: its texts are the preset's", async () => {
		await writePresetNote(ID, "dan", {
			dropped: [
				{ patchset: 1, file: "a\u202e", line: "x\ny", why: 'no line "\u202e"' },
			],
		});
		expect((await readPresetNote(ID, "dan"))?.dropped).toEqual([
			{
				patchset: 1,
				file: "a\\u202e",
				line: "x\\u000ay",
				why: 'no line "\\u202e"',
			},
		]);
	});

	it("keeps at most 200", async () => {
		await writePresetNote(ID, "dan", {
			dropped: Array.from({ length: 250 }, (_, i) => d(i)),
		});
		expect((await readPresetNote(ID, "dan"))?.dropped).toHaveLength(NOTE_MAX);
	});

	it("refuses a review id that isn't one", async () => {
		await expect(readPresetNote("../x", "dan")).rejects.toThrow(
			"Invalid review id",
		);
		await expect(
			writePresetNote("../x", "dan", { dropped: [] }),
		).rejects.toThrow("Invalid review id");
	});
});
