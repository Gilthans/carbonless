import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../test/pr-fixture";
import {
	fetchPrMeta,
	fetchRuleReads,
	GhAbortedError,
	postReply,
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
		});
	});

	it("reads the network failing, with gh's line", () => {
		expect(
			transientFailure(
				"error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
			),
		).toEqual({
			kind: "unreachable",
			line: "error connecting to api.github.com",
		});
		expect(
			transientFailure(
				'Post "https://api.github.com/graphql": read tcp 10.0.0.1:5->1.2.3.4:443: read: connection reset by peer',
			)?.kind,
		).toBe("unreachable");
	});

	it("leaves a refusal, a 4xx or a logout alone", () => {
		for (const text of [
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

	for (const network of [false, true]) {
		it(`\`gh auth status\` failing on ${network ? "the network" : "a 5xx"} doesn't read as not logged in`, async () => {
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

	it("stops in its pause before the retry when the read is aborted", async () => {
		// A pause far longer than the test's timeout: only the abort ends it.
		vi.stubEnv("CRB_GH_RETRY_MS", "600000");
		pr.scenario({ unavailable: { match: "pr view", times: "always" } });
		const stop = new AbortController();
		const read = fetchPrMeta(ref, { signal: stop.signal });
		await vi.waitFor(() => expect(calls(pr.ghLog(), "pr view")).toBe(1), {
			timeout: 20_000,
		});
		stop.abort();
		await expect(read).rejects.toBeInstanceOf(GhAbortedError);
		expect(calls(pr.ghLog(), "pr view")).toBe(1);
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
			error: "GitHub is unavailable (HTTP 504)",
		});
		expect(views[1]?.attrs).toMatchObject({ exit: 0, attempt: 2 });
		expect(views[1]?.error).toBeUndefined();
	});
});
