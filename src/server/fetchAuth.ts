import { runGh } from "./gh.js";
import { runGit } from "./git.js";

/*
 * gh's login for crb's fetches without a gh process per fetch (CAR-416).
 *
 * The credential helper (`gh auth git-credential`) costs a 401 round trip
 * and two gh processes (get, then store) on every fetch of a private repo:
 * ~1 s on Linux, more on Windows. Instead the token is read once
 * (`gh auth token`, again after a failed fetch, and beside a fetch once
 * TOKEN_TTL_MS old) and handed
 * to git as an Authorization header scoped to the remote's host, through
 * git's environment (GIT_CONFIG_COUNT, git 2.31+; older git ignores it and
 * falls back to the helper): never on a command line.
 */

/** How long a token read from gh is used before it is read again. */
const TOKEN_TTL_MS = 10 * 60_000;

/** Each clone's https origin host, once read (by clone path). */
const hosts = new Map<string, string | null>();

/**
 * Each host's token, as read at `at` (null: gh gave none); `value` once
 * it is in.
 */
const tokens = new Map<
	string,
	{ at: number; token: Promise<string | null>; value?: string | null }
>();

/** GitHub's tokens (`gho_…`, `ghp_…`, `github_pat_…`): nothing that could break a header. */
const TOKEN = /^[A-Za-z0-9_.-]{1,255}$/;

/**
 * The host of an `https://` origin URL without credentials in it, else
 * null (ssh, a local path, a file:// URL: gh's login isn't theirs).
 */
function httpsHost(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
		return null;
	}
	return parsed.host || null;
}

async function originHost(path: string): Promise<string | null> {
	const known = hosts.get(path);
	if (known !== undefined) return known;
	const url = (
		await runGit(path, ["config", "--get", "remote.origin.url"], {
			allowFailure: true,
		})
	).trim();
	// No origin yet (a repo ensureRepoInit made): asked again next time.
	if (!url) return null;
	const host = httpsHost(url);
	hosts.set(path, host);
	return host;
}

function tokenFor(host: string): Promise<string | null> {
	const now = Date.now();
	const cached = tokens.get(host);
	if (cached && now - cached.at < TOKEN_TTL_MS) return cached.token;
	const token = runGh(["auth", "token", "--hostname", host]).then(
		(out) => {
			const t = out.trim();
			return TOKEN.test(t) ? t : null;
		},
		() => null,
	);
	const entry: {
		at: number;
		token: Promise<string | null>;
		value?: string | null;
	} = {
		at: now,
		token,
	};
	void token.then((value) => {
		entry.value = value;
	});
	tokens.set(host, entry);
	// Past its TTL, a token read last still serves this fetch, the new one
	// read beside it for the next (CAR-459): no fetch waits on gh but a
	// server's first. One GitHub refuses sends its fetch through the
	// helper and is read anew (forgetFetchToken). When gh gave none (or
	// hasn't answered yet), this fetch waits for the new read.
	return typeof cached?.value === "string"
		? Promise.resolve(cached.value)
		: token;
}

/**
 * The environment that gives a fetch in the clone at `path` gh's token,
 * or {} (not an https origin, no token from gh).
 */
export async function fetchAuthEnv(
	path: string,
): Promise<Record<string, string>> {
	const host = await originHost(path);
	if (!host) return {};
	const token = await tokenFor(host);
	if (!token) return {};
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return {
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
	};
}

/** Drops the clone's cached token: the next fetch reads it from gh again. */
export function forgetFetchToken(path: string): void {
	const host = hosts.get(path);
	if (host) tokens.delete(host);
}

/** Forgets every cached host and token (tests). */
export function resetFetchAuth(): void {
	hosts.clear();
	tokens.clear();
}
