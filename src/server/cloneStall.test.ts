import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../test/git-fixture";
import {
	clonePath,
	ensureClone,
	FetchStallError,
	forgetCheckedClones,
	PR_FETCH_STALL_MS,
	withRepoLock,
} from "./clone";
import { ghRunning } from "./gh";
import { stallWatchCount } from "./git";

/*
 * CAR-447: a repo's first clone (`gh repo clone`) that makes no progress
 * for PR_FETCH_STALL_MS is stopped, gh and what it started (the stalled
 * git's remote), and started afresh once; a second stall fails with a
 * FetchStallError and lets the repo lock go. gh is test/stall-gh.mjs
 * through a shell shim first on PATH (POSIX only: Windows' spawn of `gh`
 * finds no shim; its tree kill is prFetchTimeout.test.ts's and
 * winTree.test.ts's), and the window passes on a fake clock.
 */

// Real git and node processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

const STALL_GH = resolve(__dirname, "../../test/stall-gh.mjs");

describe.skipIf(process.platform === "win32")(
	"a first clone GitHub stalls on",
	() => {
		let origin: GitFixture;
		let dir: string;
		let server: Server;
		let sockets: Set<Socket>;
		/** The stalled remotes whose connection closed: gone. */
		let gone: Set<number>;
		const saved: Record<string, string | undefined> = {};
		const path = () => clonePath("acme", "stallwidget");

		const lines = (file: string) =>
			existsSync(join(dir, file))
				? readFileSync(join(dir, file), "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
				: [];
		const stalls = () => lines("pids").map(Number);

		const setEnv = (vars: Record<string, string>) => {
			for (const [k, v] of Object.entries(vars)) {
				if (!(k in saved)) saved[k] = process.env[k];
				process.env[k] = v;
			}
		};

		beforeEach(async () => {
			gone = new Set();
			sockets = new Set();
			server = createServer((socket) => {
				sockets.add(socket);
				let pid = 0;
				let line = "";
				socket.on("data", (chunk) => {
					line += chunk.toString();
					if (pid === 0 && line.includes("\n"))
						pid = Number(line.split("\n")[0]);
				});
				socket.on("error", () => {});
				socket.on("close", () => gone.add(pid));
			});
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
			origin = createGitFixture([{ message: "c0", files: { "a.txt": "a\n" } }]);
			dir = mkdtempSync(join(tmpdir(), "crb-stall-gh-"));
			const gh = join(dir, "gh");
			writeFileSync(
				gh,
				`#!/bin/sh\nexec "${process.execPath}" "${STALL_GH}" "$@"\n`,
			);
			chmodSync(gh, 0o755);
			setEnv({
				// First, before the fake gh and the trap.
				PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
				CRB_STALL_GH_DIR: dir,
				CRB_STALL_GH_ORIGIN: origin.path,
				CRB_STALL_GH_PORT: String((server.address() as { port: number }).port),
			});
			forgetCheckedClones();
			rmSync(path(), { recursive: true, force: true });
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		});

		afterEach(async () => {
			vi.useRealTimers();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((r) => server.close(() => r()));
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
				delete saved[k];
			}
			forgetCheckedClones();
			rmSync(path(), { recursive: true, force: true });
			rmSync(`${path()}.lock`, { force: true });
			rmSync(dir, { recursive: true, force: true });
			origin.cleanup();
		});

		const watch = (promise: Promise<unknown>) => {
			const state: { done: boolean; error: Error | null } = {
				done: false,
				error: null,
			};
			promise.then(
				() => {
					state.done = true;
				},
				(error: Error) => {
					state.error = error;
					state.done = true;
				},
			);
			return state;
		};

		/** Waits until the `n`th clone's remote has connected (on the fake clock's checks). */
		const connected = (n: number) =>
			vi.waitFor(() => expect(stalls()).toHaveLength(n), { timeout: 10_000 });

		/**
		 * Stalls the clone running now: moves the clock 2 s per check (200
		 * ms) until `done` holds, which must hold as soon as that clone is
		 * stopped (the next one started, or the call settled). Small steps,
		 * so a gh just started has some 3 s of real time (15 checks) before
		 * its window is up: never stalled before its remote connects. A
		 * progress update read late only restarts the watch.
		 */
		const stallUntil = (done: () => boolean) =>
			vi.waitFor(
				() => {
					if (!done()) vi.advanceTimersByTime(PR_FETCH_STALL_MS / 15);
					expect(done()).toBe(true);
				},
				{ timeout: 20_000, interval: 200 },
			);

		/** Waits for `done` with the clock moving only as the checks do. */
		const until = (done: () => boolean) =>
			vi.waitFor(() => expect(done()).toBe(true), { timeout: 20_000 });

		/** gh's tree is gone: no gh child left, each stalled remote's connection closed. */
		const treesGone = async () => {
			await vi.waitFor(() => expect(ghRunning().children).toEqual([]), {
				timeout: 10_000,
			});
			for (const pid of stalls()) {
				expect(pid).toBeGreaterThan(0);
				await vi.waitFor(() => expect(gone.has(pid)).toBe(true), {
					timeout: 10_000,
				});
			}
		};

		it("a stalled clone is stopped and started afresh once, which clones", async () => {
			writeFileSync(join(dir, "stalls"), "1");
			const clone = watch(ensureClone("acme", "stallwidget"));
			await connected(1);
			expect(clone.done).toBe(false);
			// The retry is a real clone: the clock stays put while it runs.
			await stallUntil(() => lines("clones").length === 2 || clone.done);
			await until(() => clone.done);
			expect(clone.error).toBeNull();
			expect(lines("clones")).toHaveLength(2);
			expect(existsSync(join(path(), "HEAD"))).toBe(true);
			expect(existsSync(`${path()}.partial`)).toBe(false);
			await treesGone();
		});

		it("a second stall fails with a stall error: trees killed, the partial clone and the lock gone", async () => {
			writeFileSync(join(dir, "stalls"), "2");
			const clone = watch(ensureClone("acme", "stallwidget"));
			await connected(1);
			await stallUntil(() => lines("clones").length === 2 || clone.done);
			await connected(2);
			expect(clone.done).toBe(false);
			await stallUntil(() => clone.done);
			expect(clone.error).toBeInstanceOf(FetchStallError);
			expect(clone.error?.message).toBe(
				"GitHub stopped sending the repo (nothing for 30 s, twice); try again",
			);
			expect(lines("clones")).toHaveLength(2);
			expect(existsSync(path())).toBe(false);
			expect(existsSync(`${path()}.partial`)).toBe(false);
			await treesGone();
			await expect(
				withRepoLock(path(), async () => "free", { timeoutMs: 0 }),
			).resolves.toBe("free");
		});

		/**
		 * CAR-596: a second open of the repo waits for the first one's
		 * clone while it makes progress, past the lock's old 120 s, on a
		 * clock that moves Date too (the lock's deadline reads it).
		 */
		const progressFor = async (ms: number, waiter: { done: boolean }) => {
			for (let moved = 0; moved < ms; moved += 20_000) {
				const before = stallWatchCount();
				vi.advanceTimersByTime(20_000);
				for (const socket of sockets) socket.write("t");
				// The update reached crb (it restarted the watch).
				await vi.waitFor(
					() => expect(stallWatchCount()).toBeGreaterThan(before),
					{ timeout: 5000 },
				);
				expect(waiter.done).toBe(false);
			}
		};

		it("a second open waits for a clone that keeps making progress, past the old 120 s, then has it", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			writeFileSync(join(dir, "stalls"), "1");
			const first = watch(ensureClone("acme", "stallwidget"));
			await connected(1);
			const second = watch(ensureClone("acme", "stallwidget"));
			await progressFor(200_000, second);
			expect(first.done).toBe(false);
			// GitHub stops: its retry clones, and the second open has it.
			await stallUntil(() => lines("clones").length === 2 || first.done);
			await until(() => first.done && second.done);
			expect(first.error).toBeNull();
			expect(second.error).toBeNull();
			expect(lines("clones")).toHaveLength(2);
			expect(existsSync(join(path(), "HEAD"))).toBe(true);
			await treesGone();
		});

		it("a second open waiting for a clone GitHub stalls on twice fails with its stall error, cloning nothing itself", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			writeFileSync(join(dir, "stalls"), "3");
			const first = watch(ensureClone("acme", "stallwidget"));
			await connected(1);
			const second = watch(ensureClone("acme", "stallwidget"));
			await stallUntil(() => lines("clones").length === 2 || first.done);
			await connected(2);
			await stallUntil(() => first.done);
			expect(first.error).toBeInstanceOf(FetchStallError);
			await until(() => second.done);
			expect(second.error).toBe(first.error);
			// No third clone: the second open took the first's word for it.
			expect(lines("clones")).toHaveLength(2);
			expect(existsSync(`${path()}.lock`)).toBe(false);
			await treesGone();
		});

		// Last: crb remembers, for the rest of the process, that gh lacks the flag.
		it("a gh before 2.88 (no --no-upstream) clones without it", async () => {
			writeFileSync(join(dir, "stalls"), "0");
			setEnv({ CRB_STALL_GH_OLD: "1" });
			vi.useRealTimers();
			await ensureClone("acme", "stallwidget");
			expect(existsSync(join(path(), "HEAD"))).toBe(true);
			// The refusal appended nothing: one clone, without the flag.
			expect(lines("clones")).toHaveLength(1);
		});
	},
);
