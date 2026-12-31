import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AutoNote, AutoNoteFile } from "./autoNote.js";

const NOTE: AutoNote = {
	since: "2026-12-31T10:00:00.000Z",
	viewer: "octo",
	repos: [],
	skipped: [],
	tried: [],
};

describe("the automatic setting's note, under its lock (CAR-604)", () => {
	let dir: string;
	const saved = process.env.XDG_STATE_HOME;
	const state = () => join(dir, "carbonless");
	const lock = () => join(state(), "triage-auto", "claim.json");
	const noted = () =>
		JSON.parse(readFileSync(join(state(), "triage-auto.json"), "utf8"));
	const file = (options?: { staleMs?: number; waitMs?: number }) =>
		new AutoNoteFile(() => ({ pid: process.pid, port: 1 }), options);
	/** Another server's lock: its pid lives. */
	const theirs = () => {
		mkdirSync(join(state(), "triage-auto"), { recursive: true });
		writeFileSync(
			lock(),
			JSON.stringify({ pid: process.pid, port: 2, token: "theirs" }),
		);
	};
	const write = (f: AutoNoteFile, step = vi.fn()) => {
		const done = f.change(async () => {
			step();
			return { note: NOTE, answer: "kept" };
		});
		return { done, step };
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-auto-note-"));
		process.env.XDG_STATE_HOME = dir;
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = saved;
		rmSync(dir, { recursive: true, force: true });
	});

	it("waits for another server's change, then makes its own and lets the lock go", async () => {
		await write(file()).done;
		theirs();
		const reads = vi.spyOn(AutoNoteFile.prototype, "read");
		const { done, step } = write(file());
		// Its look at the lock is over by the time another file's is.
		await expect(write(file({ waitMs: 60 })).done).rejects.toThrow(/locked/);
		expect(step).not.toHaveBeenCalled();
		expect(reads).not.toHaveBeenCalled();
		reads.mockRestore();
		rmSync(lock());
		expect(await done).toBe("kept");
		expect(existsSync(lock())).toBe(false);
	});

	it("gives up on a lock that is never let go: nothing is changed, and it is left alone", async () => {
		theirs();
		const { done, step } = write(file({ waitMs: 60 }));
		await expect(done).rejects.toThrow("locked by another crb server");
		expect(step).not.toHaveBeenCalled();
		expect(existsSync(join(state(), "triage-auto.json"))).toBe(false);
		expect(JSON.parse(readFileSync(lock(), "utf8")).token).toBe("theirs");
	});

	it("takes over a lock nobody touches: a dead server's, whose pid another process has", async () => {
		theirs();
		expect(await write(file({ staleMs: 60 })).done).toBe("kept");
		expect(noted()).toEqual(NOTE);
	});

	it("one that lost its lock meanwhile writes nothing", async () => {
		await expect(
			file().change(async () => {
				theirs();
				return { note: NOTE, answer: null };
			}),
		).rejects.toThrow(/lost its lock/);
		expect(existsSync(join(state(), "triage-auto.json"))).toBe(false);
	});
});
