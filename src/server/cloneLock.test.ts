import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockCreateBusy, withRepoLock } from "./clone";

/**
 * Refusals to inject into the lock's create (`open(lock, "wx")`): each
 * queued code fails one create; `always` fails every one.
 */
const refuse = vi.hoisted(() => ({
	queue: [] as string[],
	always: undefined as string | undefined,
	creates: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof FsPromises>();
	return {
		...fs,
		open: (...args: Parameters<typeof fs.open>) => {
			if (String(args[0]).endsWith(".lock") && args[1] === "wx") {
				refuse.creates++;
				const code = refuse.queue.shift() ?? refuse.always;
				if (code) {
					return Promise.reject(
						Object.assign(new Error(`${code}: operation not permitted`), {
							code,
						}),
					);
				}
			}
			return fs.open(...args);
		},
	};
});

/** Runs `fn` as if on `platform` (process.platform is read once per call). */
async function on<T>(
	platform: NodeJS.Platform,
	fn: () => Promise<T>,
): Promise<T> {
	const real = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: platform });
	try {
		return await fn();
	} finally {
		if (real) Object.defineProperty(process, "platform", real);
	}
}

describe("a lock create the OS refuses (CAR-352)", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "crb-lock-busy-"));
		refuse.queue = [];
		refuse.always = undefined;
		refuse.creates = 0;
	});
	afterEach(() => rmSync(tmp, { recursive: true, force: true }));

	it.each(["EPERM", "EACCES"])(
		"on Windows, %s (a just-released lock still going away) is waited for like a holder, then taken",
		async (code) => {
			const path = join(tmp, "repo.git");
			refuse.queue = [code, code];
			const got = await on("win32", () =>
				withRepoLock(path, async () => "got it", { timeoutMs: 60_000 }),
			);
			expect(got).toBe("got it");
			expect(refuse.creates).toBe(3);
			expect(existsSync(`${path}.lock`)).toBe(false);
		},
	);

	it("on Windows, a refusal that outlasts the wait fails with it, not as a lock to delete", async () => {
		const path = join(tmp, "repo.git");
		refuse.always = "EPERM";
		await expect(
			on("win32", () =>
				withRepoLock(path, async () => "got it", { timeoutMs: 0 }),
			),
		).rejects.toMatchObject({ code: "EPERM" });
	});

	it.each(["linux", "darwin"] as const)(
		"on %s, EPERM is a cache dir crb can't write: it fails at the first try",
		async (platform) => {
			const path = join(tmp, "repo.git");
			refuse.always = "EPERM";
			await expect(
				on(platform, () =>
					withRepoLock(path, async () => "got it", { timeoutMs: 60_000 }),
				),
			).rejects.toMatchObject({ code: "EPERM" });
			expect(refuse.creates).toBe(1);
		},
	);

	it("an error no wait fixes fails at once on every platform", async () => {
		for (const platform of ["win32", "linux"] as const) {
			refuse.creates = 0;
			refuse.always = "ENOSPC";
			await expect(
				on(platform, () =>
					withRepoLock(join(tmp, "repo.git"), async () => "got it", {
						timeoutMs: 60_000,
					}),
				),
			).rejects.toMatchObject({ code: "ENOSPC" });
			expect(refuse.creates).toBe(1);
		}
	});

	it("lockCreateBusy: EEXIST anywhere; EPERM and EACCES on Windows only", () => {
		expect(lockCreateBusy("EEXIST", "linux")).toBe(true);
		expect(lockCreateBusy("EEXIST", "win32")).toBe(true);
		expect(lockCreateBusy("EPERM", "win32")).toBe(true);
		expect(lockCreateBusy("EACCES", "win32")).toBe(true);
		expect(lockCreateBusy("EPERM", "linux")).toBe(false);
		expect(lockCreateBusy("EACCES", "darwin")).toBe(false);
		expect(lockCreateBusy("ENOENT", "win32")).toBe(false);
		expect(lockCreateBusy(undefined, "win32")).toBe(false);
	});
});
