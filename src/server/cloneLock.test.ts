import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS, testGitEnv } from "../../test/git-fixture";
import { lockCreateBusy, withRepoLock } from "./clone";
import { MAINTAINED_AT, maintainClone } from "./maintenance";

// Real git for maintenance's clone: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/**
 * Refusals to inject into the lock's create (`open(lock, "wx")`): each
 * queued code fails one create; `always` fails every one.
 */
const refuse = vi.hoisted(() => ({
	queue: [] as string[],
	always: undefined as string | undefined,
	creates: 0,
	refused: 0,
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
					refuse.refused++;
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

const refusals = () => refuse.refused;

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
		refuse.refused = 0;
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

	it("on Windows, refusals that go on fail with the refusal after maxRefusals looks, long before the open's deadline", async () => {
		const path = join(tmp, "repo.git");
		refuse.always = "EPERM";
		await expect(
			on("win32", () =>
				withRepoLock(path, async () => "got it", {
					timeoutMs: 60_000,
					maxRefusals: 3,
				}),
			),
		).rejects.toMatchObject({ code: "EPERM" });
		// It waited (3 looks), then gave up on its own count, not the 60 s.
		expect(refusals()).toBe(3);
	});

	it("on Windows, refusals that clear go on to wait for a real holder past maxRefusals, until it lets go", async () => {
		const path = join(tmp, "repo.git");
		let release = () => {};
		const held = withRepoLock(
			path,
			() =>
				new Promise<void>((r) => {
					release = r;
				}),
		);
		await vi.waitFor(() => expect(existsSync(`${path}.lock`)).toBe(true));
		refuse.creates = 0;
		refuse.queue = ["EPERM", "EPERM"];
		const waiting = on("win32", () =>
			withRepoLock(path, async () => "got it", {
				timeoutMs: 60_000,
				maxRefusals: 3,
			}),
		);
		// Two refusals, then the holder's lock (EEXIST)...
		await vi.waitFor(() => expect(refuse.creates).toBeGreaterThan(4), {
			timeout: 10_000,
		});
		// ...then two more: 4 in all, never 3 in a row (the holder's lock
		// between them starts the count again).
		refuse.queue = ["EPERM", "EPERM"];
		const seen = refuse.creates;
		await vi.waitFor(() => expect(refuse.creates).toBeGreaterThan(seen + 3), {
			timeout: 10_000,
		});
		expect(refusals()).toBe(4);
		release();
		await held;
		expect(await waiting).toBe("got it");
	});

	it("on Windows, a refusal at the open's deadline fails with it, never as a lock to delete", async () => {
		const path = join(tmp, "repo.git");
		refuse.always = "EPERM";
		await expect(
			on("win32", () =>
				withRepoLock(path, async () => "got it", { timeoutMs: 0 }),
			),
		).rejects.toMatchObject({ code: "EPERM" });
	});

	describe("maintenance, which never waits for the lock", () => {
		const git = (cwd: string, args: string[]) =>
			execFileSync("git", args, {
				cwd,
				encoding: "utf8",
				env: testGitEnv(),
			}).trim();
		const bare = () => {
			const path = join(tmp, "repos", "acme", "widget.git");
			mkdirSync(path, { recursive: true });
			git(tmp, ["init", "--quiet", "--bare", path]);
			return path;
		};

		it("on Windows, a lock just released and still going away is busy: tried later, nothing recorded or thrown", async () => {
			const path = bare();
			refuse.always = "EPERM";
			expect(await on("win32", () => maintainClone(path))).toEqual({
				ran: false,
				reason: "busy",
			});
			expect(
				git(path, ["config", "--default", "", "--get", MAINTAINED_AT]),
			).toBe("");
		});

		it("on Linux, EPERM is a real failure: it is thrown, and the day is recorded", async () => {
			const path = bare();
			refuse.always = "EPERM";
			await expect(
				on("linux", () => maintainClone(path)),
			).rejects.toMatchObject({ code: "EPERM" });
			expect(
				git(path, ["config", "--default", "", "--get", MAINTAINED_AT]),
			).not.toBe("");
		});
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
