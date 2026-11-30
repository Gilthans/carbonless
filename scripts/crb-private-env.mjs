#!/usr/bin/env node
import { createHash } from "node:crypto";
// A worktree's own crb state and config (.crb-dev/) and cache
// (~/.cache/carbonless-worktrees/<name>), so its crb never finds, nor starts
// a server on, the owner's (port 4747), and never reads or writes main's
// clones and caches (CAR-337): pnpm dev
// (scripts/dev.mjs) and agent worktrees (scripts/agent-worktree.sh, which
// runs this as `node scripts/crb-private-env.mjs <dir> <port>` and sources
// nothing else) use it.
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/**
 * gh's config dir (its login) as `env` has it, before XDG_CONFIG_HOME is
 * overridden: gh follows XDG_CONFIG_HOME, so a private one would log it
 * out. `$GH_CONFIG_DIR` when set, else `${XDG_CONFIG_HOME:-~/.config}/gh`.
 */
export function ghConfigDir(env = process.env) {
	if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
	const xdg = env.XDG_CONFIG_HOME;
	return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "gh");
}

/**
 * The cache dir as `env` has it, before XDG_CACHE_HOME is overridden; an
 * unset, empty or relative one (invalid, says the XDG spec) is ~/.cache, as
 * for crb (src/server/paths.ts) and test traces (test/trace-run.ts).
 */
function sharedCacheDir(env) {
	const xdg = env.XDG_CACHE_HOME;
	return xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
}

/**
 * The worktree's own crb cache: `~/.cache/carbonless-worktrees/<name>`, next
 * to main's `~/.cache/carbonless`, never inside it, and outside every repo
 * (a review's agent runs in it, and must not find the worktree's CLAUDE.md
 * or git above its cwd). `<name>` is the worktree's folder name (anything
 * but letters, digits, `.`, `_` and `-` as `_`) plus 8 hex digits of the
 * sha256 of its absolute path, so two worktrees of one name never share it.
 */
export function privateCacheDir(dir) {
	const abs = resolve(dir);
	const name = basename(abs).replace(/[^A-Za-z0-9._-]/g, "_") || "root";
	const hash = createHash("sha256").update(abs).digest("hex").slice(0, 8);
	return join(homedir(), ".cache", "carbonless-worktrees", `${name}-${hash}`);
}

/** What stays shared, and so is pinned before the private XDG dirs move it. */
const SHARED = [
	"GH_CONFIG_DIR",
	"PLAYWRIGHT_BROWSERS_PATH",
	"CRB_TEST_TRACE_ROOT",
];

/**
 * The environment of the worktree at `dir`: its private XDG dirs, and what
 * must stay shared although it follows them, computed from `env` (the
 * environment before them; a value it already sets wins): gh's login,
 * Playwright's global browsers (on Linux only: elsewhere Playwright doesn't
 * follow XDG_CACHE_HOME), and test runs' traces (where `pnpm test-profile`
 * looks).
 */
export function privateDirs(
	dir,
	env = process.env,
	platform = process.platform,
) {
	const cache = sharedCacheDir(env);
	return {
		XDG_STATE_HOME: join(dir, ".crb-dev", "state"),
		XDG_CONFIG_HOME: join(dir, ".crb-dev", "config"),
		XDG_CACHE_HOME: privateCacheDir(dir),
		GH_CONFIG_DIR: ghConfigDir(env),
		...(platform === "linux" && {
			PLAYWRIGHT_BROWSERS_PATH:
				env.PLAYWRIGHT_BROWSERS_PATH || join(cache, "ms-playwright"),
		}),
		CRB_TEST_TRACE_ROOT:
			env.CRB_TEST_TRACE_ROOT || join(cache, "carbonless", "test-traces"),
	};
}

/** `value` as one single-quoted shell word: nothing in it is expanded. */
export function shellQuote(value) {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The worktree's .envrc, to source before running crb: the private dirs,
 * and each shared one unless the shell already sets it. Every value is
 * single-quoted, so no path can run a command or break the file.
 */
export function envrc(dir, env = process.env, platform = process.platform) {
	return Object.entries(privateDirs(dir, env, platform))
		.map(([k, v]) =>
			SHARED.includes(k)
				? `[ -n "\${${k}:-}" ] || ${k}=${shellQuote(v)}; export ${k}\n`
				: `export ${k}=${shellQuote(v)}\n`,
		)
		.join("");
}

/**
 * The main carbonless config (`~/.config/carbonless/config.json`, or under
 * `$XDG_CONFIG_HOME`): the one before a worktree's .envrc overrides it, so a
 * `.crb-dev/config` XDG_CONFIG_HOME (some worktree's) counts as unset.
 */
export function mainConfigFile(env = process.env) {
	const xdg = env.XDG_CONFIG_HOME;
	const own =
		xdg && isAbsolute(xdg) && !/[\\/]\.crb-dev[\\/]config[\\/]*$/.test(xdg);
	return join(
		own ? xdg : join(homedir(), ".config"),
		"carbonless",
		"config.json",
	);
}

/** A bare host name or address: no scheme, path, port or spaces. */
const isHost = (host) =>
	isIP(host) !== 0 || /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host);

/**
 * The host a worktree's crb serves on, from the main config's
 * `serve.worktreeHost`: `{ host }`, `{}` when unset (or no main config),
 * `{ problem }` when it isn't a host.
 */
export function worktreeHost(env = process.env) {
	let config;
	try {
		config = JSON.parse(readFileSync(mainConfigFile(env), "utf8"));
	} catch {
		return {};
	}
	const value = config?.serve?.worktreeHost;
	if (value === undefined) return {};
	const host = typeof value === "string" ? value.trim() : "";
	if (isHost(host)) return { host };
	return {
		problem: `serve.worktreeHost must be a host name or address (no scheme, path or spaces), not ${JSON.stringify(value)}; host left as it was`,
	};
}

/**
 * Sets the private config's serve port (0: any free one) and, when given,
 * its host, keeping the rest of the file: without a port, crb serve would
 * fall back to 4747.
 */
export function writePrivateConfig(dir, port, host) {
	const configDir = join(privateDirs(dir).XDG_CONFIG_HOME, "carbonless");
	const file = join(configDir, "config.json");
	let config = {};
	try {
		const read = JSON.parse(readFileSync(file, "utf8"));
		if (read && typeof read === "object" && !Array.isArray(read)) config = read;
	} catch {
		// Missing or not JSON: a fresh one.
	}
	const serve =
		config.serve && typeof config.serve === "object" ? config.serve : {};
	config.serve = { ...serve, port, ...(host ? { host } : {}) };
	mkdirSync(configDir, { recursive: true });
	writeFileSync(file, `${JSON.stringify(config, null, "\t")}\n`);
}

/** Removes a server.json a killed dev server left behind. */
export function removeStaleState(dir) {
	rmSync(join(privateDirs(dir).XDG_STATE_HOME, "carbonless", "server.json"), {
		force: true,
	});
}

/** Whether crb answers /api/version on 127.0.0.1:`port` within `timeoutMs`. */
export async function waitForLiveServer(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/api/version`, {
				signal: AbortSignal.timeout(1000),
			});
			const body = await res.json();
			if (res.ok && typeof body?.version === "string") return true;
		} catch {
			// Not up yet.
		}
		await sleep(200);
	}
	return false;
}

/**
 * Removes the private cache of the worktree at `dir` (after or before the
 * worktree goes): only `privateCacheDir(dir)`, never anything else. Returns
 * the folder.
 */
export function removePrivateCache(dir) {
	const cache = privateCacheDir(dir);
	rmSync(cache, { recursive: true, force: true });
	return cache;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	if (args[0] === "--remove-cache" && args[1]) {
		console.log(`removed ${removePrivateCache(args[1])}`);
		process.exit(0);
	}
	const [dir, port = "0"] = args;
	if (!dir || !existsSync(dir)) {
		console.error(
			"usage: node scripts/crb-private-env.mjs <dir> [port]\n" +
				"       node scripts/crb-private-env.mjs --remove-cache <dir>",
		);
		process.exit(1);
	}
	const { host, problem } = worktreeHost();
	if (problem) console.error(`${mainConfigFile()}: ${problem}`);
	writePrivateConfig(dir, Number(port), host);
	writeFileSync(join(dir, ".envrc"), envrc(dir));
	process.stdout.write(envrc(dir));
}
