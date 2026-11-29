import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quietFor } from "../test/sleep";
import {
	envrc,
	mainConfigFile,
	privateDirs,
	removeStaleState,
	waitForLiveServer,
	worktreeHost,
	writePrivateConfig,
} from "./crb-private-env.mjs";

describe("a worktree's private crb state and config", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "crb-private-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const config = () =>
		JSON.parse(
			readFileSync(join(dir, ".crb-dev/config/carbonless/config.json"), "utf8"),
		);

	it("lives in .crb-dev, whatever XDG the shell has; gh, browsers and test traces stay shared", () => {
		const env = {
			XDG_CONFIG_HOME: "/home/me/.cfg",
			XDG_CACHE_HOME: "/home/me/.c",
		};
		const state = join(dir, ".crb-dev", "state");
		const cfg = join(dir, ".crb-dev", "config");
		const cache = join(dir, ".crb-dev", "cache");
		expect(privateDirs(dir, env)).toEqual({
			XDG_STATE_HOME: state,
			XDG_CONFIG_HOME: cfg,
			// crb's clones and caches: never the owner's main's (CAR-337).
			XDG_CACHE_HOME: cache,
			// gh follows XDG_CONFIG_HOME: pinned to where its login is.
			GH_CONFIG_DIR: "/home/me/.cfg/gh",
			// Playwright follows XDG_CACHE_HOME: pinned to the global browsers.
			PLAYWRIGHT_BROWSERS_PATH: "/home/me/.c/ms-playwright",
			// Test runs trace under XDG_CACHE_HOME: kept where test-profile
			// (and every other worktree) finds them.
			CRB_TEST_TRACE_ROOT: "/home/me/.c/carbonless/test-traces",
		});
		expect(envrc(dir, env)).toBe(
			[
				`export XDG_STATE_HOME="${state}"`,
				`export XDG_CONFIG_HOME="${cfg}"`,
				`export XDG_CACHE_HOME="${cache}"`,
				`export GH_CONFIG_DIR="\${GH_CONFIG_DIR:-/home/me/.cfg/gh}"`,
				`export PLAYWRIGHT_BROWSERS_PATH="\${PLAYWRIGHT_BROWSERS_PATH:-/home/me/.c/ms-playwright}"`,
				`export CRB_TEST_TRACE_ROOT="\${CRB_TEST_TRACE_ROOT:-/home/me/.c/carbonless/test-traces}"`,
				"",
			].join("\n"),
		);
	});

	it("finds the real cache dir before the override; a set value wins", () => {
		const shared = (env: Record<string, string | undefined>) => {
			const d = privateDirs(dir, env);
			return [d.PLAYWRIGHT_BROWSERS_PATH, d.CRB_TEST_TRACE_ROOT];
		};
		expect(
			shared({ PLAYWRIGHT_BROWSERS_PATH: "/pw", CRB_TEST_TRACE_ROOT: "/tr" }),
		).toEqual(["/pw", "/tr"]);
		// Unset, empty or relative XDG_CACHE_HOME: ~/.cache.
		for (const xdg of [undefined, "", "rel/dir"]) {
			expect(shared({ XDG_CACHE_HOME: xdg })).toEqual([
				join(homedir(), ".cache", "ms-playwright"),
				join(homedir(), ".cache", "carbonless", "test-traces"),
			]);
		}
	});

	it("a sourced .envrc moves crb's cache into the worktree", () => {
		writeFileSync(join(dir, ".envrc"), envrc(dir, { XDG_CACHE_HOME: "/x" }));
		const out = execFileSync(
			"bash",
			["-c", `source "${join(dir, ".envrc")}" && printf %s "$XDG_CACHE_HOME"`],
			{
				env: { PATH: process.env.PATH, HOME: homedir(), XDG_CACHE_HOME: "/x" },
			},
		).toString();
		expect(out).toBe(join(dir, ".crb-dev", "cache"));
	});

	it("finds gh's real config dir before the override", () => {
		const gh = (env: Record<string, string | undefined>) =>
			privateDirs(dir, env).GH_CONFIG_DIR;
		// Already set: never overridden.
		expect(gh({ GH_CONFIG_DIR: "/gh", XDG_CONFIG_HOME: "/x" })).toBe("/gh");
		expect(gh({ XDG_CONFIG_HOME: "/x" })).toBe("/x/gh");
		// Unset, empty or relative XDG_CONFIG_HOME: ~/.config.
		for (const xdg of [undefined, "", "rel/dir"]) {
			expect(gh({ XDG_CONFIG_HOME: xdg })).toBe(
				join(homedir(), ".config", "gh"),
			);
		}
	});

	it("serves on its own port, never the default 4747", () => {
		writePrivateConfig(dir, 0);
		expect(config()).toEqual({ serve: { port: 0 } });
		// pnpm dev's port, keeping what else the file has.
		const file = join(dir, ".crb-dev/config/carbonless/config.json");
		writeFileSync(
			file,
			JSON.stringify({ serve: { host: "127.0.0.1", port: 4747 }, views: [1] }),
		);
		writePrivateConfig(dir, 4911);
		expect(config()).toEqual({
			serve: { host: "127.0.0.1", port: 4911 },
			views: [1],
		});
		// A file that isn't JSON is replaced.
		writeFileSync(file, "nope");
		writePrivateConfig(dir, 0);
		expect(config()).toEqual({ serve: { port: 0 } });
	});

	it("serves on the host the main config's serve.worktreeHost names", () => {
		const file = join(dir, ".crb-dev/config/carbonless/config.json");
		mkdirSync(join(dir, ".crb-dev/config/carbonless"), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({ serve: { port: 4911, publicUrl: "x" }, views: [1] }),
		);
		writePrivateConfig(dir, 4911, "100.64.0.1");
		expect(config()).toEqual({
			serve: { port: 4911, publicUrl: "x", host: "100.64.0.1" },
			views: [1],
		});
		// Re-run with a changed value: the new one.
		writePrivateConfig(dir, 4911, "box.example");
		expect(config().serve.host).toBe("box.example");
		// Unset: the host the file has stays, as before the setting.
		writePrivateConfig(dir, 4911);
		expect(config().serve.host).toBe("box.example");
	});

	describe("worktreeHost (the main config's serve.worktreeHost)", () => {
		let home: string;
		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "crb-main-"));
		});
		afterEach(() => rmSync(home, { recursive: true, force: true }));

		const main = (value: unknown) => {
			mkdirSync(join(home, "carbonless"), { recursive: true });
			writeFileSync(
				join(home, "carbonless", "config.json"),
				typeof value === "string" ? value : JSON.stringify(value),
			);
		};
		const read = () => worktreeHost({ XDG_CONFIG_HOME: home });

		it("reads the main config, never a worktree's private one", () => {
			expect(mainConfigFile({ XDG_CONFIG_HOME: home })).toBe(
				join(home, "carbonless", "config.json"),
			);
			// After `source .envrc`, XDG_CONFIG_HOME is some worktree's .crb-dev.
			for (const xdg of [
				undefined,
				"",
				"rel/dir",
				join(dir, ".crb-dev", "config"),
			]) {
				expect(mainConfigFile({ XDG_CONFIG_HOME: xdg })).toBe(
					join(homedir(), ".config", "carbonless", "config.json"),
				);
			}
		});

		it("is the host to write, when set and valid", () => {
			main({ serve: { host: "127.0.0.1", worktreeHost: "100.64.0.1" } });
			expect(read()).toEqual({ host: "100.64.0.1" });
			for (const host of ["box.example", "::1", "fd7a:115c::1", " box "]) {
				main({ serve: { worktreeHost: host } });
				expect(read()).toEqual({ host: host.trim() });
			}
		});

		it("is nothing when unset, or with no main config", () => {
			expect(read()).toEqual({});
			main({ serve: { host: "127.0.0.1" } });
			expect(read()).toEqual({});
			main("not json");
			expect(read()).toEqual({});
		});

		it("refuses a value that isn't a host, saying why", () => {
			for (const bad of [
				"http://box.example",
				"box.example/path",
				"two words",
				"box.example:4748",
				"bad:1",
				"[::1]",
				"",
				42,
				null,
			]) {
				main({ serve: { worktreeHost: bad } });
				const got = read();
				expect(got.host).toBeUndefined();
				expect(got.problem).toMatch(/serve\.worktreeHost/);
			}
		});
	});

	it("removes a stale server.json", () => {
		const state = join(dir, ".crb-dev", "state", "carbonless");
		mkdirSync(state, { recursive: true });
		writeFileSync(join(state, "server.json"), "{}");
		removeStaleState(dir);
		expect(() => readFileSync(join(state, "server.json"))).toThrow();
		removeStaleState(dir);
	});

	describe("waitForLiveServer", () => {
		let server: Server | undefined;
		afterEach(() => server?.close());

		it("waits until crb answers on that port, not for a file", async () => {
			const port = await new Promise<number>((done) => {
				const probe = createServer().listen(0, "127.0.0.1", () => {
					const a = probe.address();
					probe.close(() => done(typeof a === "object" && a ? a.port : 0));
				});
			});
			const waited = waitForLiveServer(port, 5000);
			let settled = false;
			void waited.then(() => {
				settled = true;
			});
			// Real time, not a fake clock: each of its 200 ms polls is a real
			// connect to the port, which a fake clock can't move past (CAR-295).
			// A wait that wrongly settles does so on its first, refused,
			// connect, well inside these two polls.
			await quietFor(400, "a wait that settled before crb answers");
			expect(settled).toBe(false);
			server = createServer((_req, res) => {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ version: "0.0.0", commit: "x" }));
			}).listen(port, "127.0.0.1");
			await expect(waited).resolves.toBe(true);
		});

		it("gives up after its time", async () => {
			await expect(waitForLiveServer(9, 300)).resolves.toBe(false);
		});
	});
});
