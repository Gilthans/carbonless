import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import { Activity, runIn } from "./activity";
import {
	fetchPrMeta,
	fetchRuleReads,
	GhAbortedError,
	postReply,
	runGh,
	transientFailure,
} from "./gh";
import { type Span, tracer } from "./trace";

// Real fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

/** gh calls in the log whose args contain `text`. */
const calls = (log: string, text: string) =>
	log.split("\n").filter((line) => line.includes(text)).length;

describe("transientFailure", () => {
	it("reads a 5xx the way each gh command prints it", () => {
		for (const text of [
			"HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)",
			"gh: HTTP 502",
			"gh: Server Error (HTTP 500)",
		]) {
			expect(transientFailure(text)?.kind, text).toBe("unavailable");
		}
		expect(transientFailure("gh: HTTP 503")).toEqual({
			kind: "unavailable",
			status: 503,
			line: "gh: HTTP 503",
		});
		// `gh auth status`'s line under "The token … is invalid".
		expect(
			transientFailure(
				"  - Error: HTTP 502: Bad Gateway (https://api.github.com/)",
			)?.kind,
		).toBe("unavailable");
	});

	it("reads the network failing, with gh's line", () => {
		expect(
			transientFailure(
				"error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
			),
		).toEqual({
			kind: "unreachable",
			reason: "error connecting to api.github.com",
			line: "error connecting to api.github.com",
		});
		expect(
			transientFailure(
				'Post "https://api.github.com/graphql": read tcp 10.0.0.1:5->1.2.3.4:443: read: connection reset by peer',
			)?.kind,
		).toBe("unreachable");
	});

	it("reads Go's net errors as Linux and Windows print them, by a short cause without addresses", () => {
		const at = 'Post "https://api.github.com/graphql": ';
		const cases: [string, string][] = [
			[
				`${at}read tcp 192.0.2.10:50123->192.0.2.1:443: read: connection reset by peer`,
				"connection reset",
			],
			[
				`${at}read tcp 192.0.2.10:50123->192.0.2.1:443: wsarecv: An existing connection was forcibly closed by the remote host.`,
				"connection reset",
			],
			[
				`${at}dial tcp 192.0.2.1:443: connectex: A connection attempt failed because the connected party did not properly respond after a period of time, or established connection failed because connected host has failed to respond.`,
				"timed out",
			],
			[
				`${at}dial tcp 192.0.2.1:443: connectex: No connection could be made because the target machine actively refused it.`,
				"connection refused",
			],
			[
				`${at}dial tcp 192.0.2.1:443: connect: connection timed out`,
				"timed out",
			],
			[
				`${at}dial tcp 192.0.2.1:443: connect: no route to host`,
				"network unreachable",
			],
			[`${at}dial tcp 192.0.2.1:443: i/o timeout`, "timed out"],
			[`${at}EOF`, "connection closed"],
			[`${at}net/http: TLS handshake timeout`, "timed out"],
		];
		for (const [line, reason] of cases) {
			const t = transientFailure(line);
			expect(t, line).toMatchObject({ kind: "unreachable", reason, line });
		}
	});

	it("leaves a refusal, a 4xx, a logout, or a 5xx named in a message alone", () => {
		for (const text of [
			"gh: Something mentions HTTP 502 inside a message",
			"GraphQL: an error about EOF handling in your query",
			"HTTP 404: Not Found (https://api.github.com/repos/a/b)",
			"gh: Bad credentials (HTTP 401)",
			"GraphQL: Could not resolve to a PullRequest with the number of 9.",
			"To get started with GitHub CLI, please run:  gh auth login",
		]) {
			expect(transientFailure(text), text).toBeNull();
		}
	});
});

describe("a gh read GitHub fails with a 5xx or the network (CAR-547)", () => {
	let pr: PrFixture;
	const ref = { owner: "acme", repo: "widget", number: 12 };
	beforeEach(() => {
		pr = createPrFixture();
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await pr.cleanup();
	});

	it("is retried once and answers", async () => {
		pr.scenario({ unavailable: { match: "pr view" } });
		const meta = await fetchPrMeta(ref);
		expect(meta.number).toBe(12);
		expect(calls(pr.ghLog(), "pr view")).toBe(2);
	});

	it("failing again says GitHub is unavailable, never not logged in, and checks no login", async () => {
		pr.scenario({ unavailable: { match: "pr view", times: "always" } });
		const error = await fetchPrMeta(ref).then(
			() => null,
			(e: unknown) => e,
		);
		expect(String(error)).toContain("GitHub is unavailable (HTTP 504)");
		expect(String(error)).not.toMatch(/logged in/);
		// One try and one retry; no third.
		expect(calls(pr.ghLog(), "pr view")).toBe(2);
		expect(pr.ghLog()).not.toMatch(/^auth status/m);
	});

	it("the network failing twice says GitHub is unreachable", async () => {
		pr.scenario({
			unavailable: { match: "pr view", times: 2, network: true },
		});
		await expect(fetchPrMeta(ref)).rejects.toThrow(
			"GitHub is unreachable (error connecting to api.github.com)",
		);
		expect(calls(pr.ghLog(), "pr view")).toBe(2);
	});

	it("a reset on Windows is retried, and failing again never reads as not logged in", async () => {
		pr.scenario({ unavailable: { match: "pr view", network: "windows" } });
		expect((await fetchPrMeta(ref)).number).toBe(12);
		expect(calls(pr.ghLog(), "pr view")).toBe(2);

		// The read and gh's own login check both reset (gh calls that an
		// invalid token): the reviewer reads the network, not a logout.
		pr.scenario({ unavailable: { network: "windows", times: "always" } });
		const error = await fetchPrMeta(ref).then(
			() => null,
			(e: unknown) => e,
		);
		expect(String(error)).toContain("GitHub is unreachable (connection reset)");
		expect(String(error)).not.toMatch(/logged in|192\.0\.2/);
	});

	it("a REST read is retried too", async () => {
		pr.scenario({
			unavailable: { match: "/protection", status: 502 },
		});
		const reads = await fetchRuleReads(ref, "main");
		expect(calls(pr.ghLog(), "/protection")).toBe(2);
		const p = reads.protection;
		expect(p.ok ? null : p.status).not.toBe(502);
	});

	it("a write is never retried, and says what happened", async () => {
		pr.scenario({ unavailable: { match: "/replies" } });
		await expect(
			postReply(ref, 1001, "Thanks", "https://github.com/acme/widget/pull/12"),
		).rejects.toThrow("GitHub is unavailable (HTTP 504)");
		expect(calls(pr.ghLog(), "/replies")).toBe(1);
	});

	for (const network of [false, true, "windows"] as const) {
		it(`\`gh auth status\` failing on ${network === "windows" ? "a Windows reset" : network ? "the network" : "a 5xx"} doesn't read as not logged in`, async () => {
			// The read fails for another reason (no such PR), so crb asks gh
			// whether it is logged in; GitHub can't answer that either.
			pr.scenario({
				unavailable: { match: "auth status", times: "always", network },
			});
			const error = await fetchPrMeta({ ...ref, number: 99 }).then(
				() => null,
				(e: unknown) => e,
			);
			expect(pr.ghLog()).toMatch(/^auth status/m);
			expect(String(error)).not.toMatch(/not logged in/);
			expect(String(error)).toMatch(/not found|could not resolve/i);
		});
	}

	it("isn't retried when the pause would take the read past its limit", async () => {
		// Both tries share one read's 60 s: a pause longer than that leaves
		// the retry no time, so the first failure stands (and nothing waits).
		vi.stubEnv("CRB_GH_RETRY_MS", "600000");
		pr.scenario({ unavailable: { match: "pr view" } });
		await expect(fetchPrMeta(ref)).rejects.toThrow(
			"GitHub is unavailable (HTTP 504)",
		);
		expect(calls(pr.ghLog(), "pr view")).toBe(1);
	});

	it("stops in its pause before the retry when the read is aborted", async () => {
		// A pause far longer than the test's timeout: only the abort ends it.
		vi.stubEnv("CRB_GH_RETRY_MS", "600000");
		pr.scenario({ unavailable: { match: "pr view", times: "always" } });
		const stop = new AbortController();
		const activity = new Activity();
		// No time limit: the cap on both tries (60 s) would skip this pause.
		const read = runIn(activity, () =>
			runGh(["pr", "view", "12", "-R", "acme/widget", "--json", "number"], {
				signal: stop.signal,
				timeoutMs: 0,
			}),
		);
		// Aborted only once the pause has begun (its step is the read's
		// current one), not while the first gh still runs.
		await vi.waitFor(
			() => expect(activity.current()?.name).toBe("gh retry wait"),
			{ timeout: 20_000 },
		);
		stop.abort();
		await expect(read).rejects.toBeInstanceOf(GhAbortedError);
		expect(calls(pr.ghLog(), "pr view")).toBe(1);
		expect(activity.size).toBe(0);
	});

	it("traces the failed try as its own span, with its status, then the retry", async () => {
		const spans: {
			name: string;
			attrs: Record<string, unknown>;
			error?: string;
		}[] = [];
		const t = tracer() as unknown as {
			enabled: boolean;
			start: (
				name: string,
				attrs?: Record<string, unknown>,
				opts?: unknown,
			) => Span;
		};
		const saved = { enabled: t.enabled, start: t.start };
		t.enabled = true;
		t.start = (name, attrs = {}) =>
			({
				context: null,
				set() {},
				end(more?: Record<string, unknown>, error?: string) {
					spans.push({ name, attrs: { ...attrs, ...more }, error });
				},
			}) as unknown as Span;
		try {
			pr.scenario({ unavailable: { match: "pr view" } });
			await fetchPrMeta(ref);
		} finally {
			t.enabled = saved.enabled;
			t.start = saved.start;
		}
		const views = spans.filter((s) => s.name === "gh pr view");
		expect(views).toHaveLength(2);
		expect(views[0]).toMatchObject({
			attrs: { exit: 1, "gh.failure": "unavailable", "http.status": 504 },
			error: expect.stringMatching(
				/^GitHub is unavailable \(HTTP 504\): HTTP 504: 504 Gateway Timeout/,
			),
		});
		expect(views[1]?.attrs).toMatchObject({ exit: 0, attempt: 2 });
		expect(views[1]?.error).toBeUndefined();
	});
});
