import { describe, expect, it } from "vitest";
import { bestCpuRatio } from "../../test/cpu";
import { ChaptersCarryError } from "./chapters/types";
import {
	FAILURE_LOG_WINDOW_MS,
	FailureLog,
	failureLine,
	MAX_MESSAGE,
	redact,
} from "./errorLog";
import { GhError } from "./errors";
import { GitError } from "./git";

describe("failureLine", () => {
	it("names the method, route pattern, status, class and review; the message's first line", () => {
		expect(
			failureLine({
				method: "GET",
				route: "/api/r/:id/placements",
				reviewId: "01abc",
				status: 500,
				error: new GitError("git diff failed: bad object\nmore"),
			}),
		).toBe(
			"crb: GET /api/r/:id/placements 500 GitError review 01abc: git diff failed: bad object",
		);
		expect(
			failureLine({
				method: "POST",
				route: undefined,
				reviewId: undefined,
				status: 502,
				error: new GhError("gh: HTTP 502"),
			}),
		).toBe("crb: POST ? 502 GhError: gh: HTTP 502");
	});

	it("adds one level of the error's cause: its class and first line", () => {
		const error = new ChaptersCarryError(
			2,
			new GitError("fatal: bad object 0123abcd\nmore of git's text"),
		);
		expect(
			failureLine({
				method: "GET",
				route: "/api/r/:id/chapters",
				reviewId: "01abc",
				status: 500,
				error,
			}),
		).toBe(
			"crb: GET /api/r/:id/chapters 500 ChaptersCarryError review 01abc: The split can't be carried to patch set 2. (cause: GitError: fatal: bad object 0123abcd)",
		);
	});

	it("redacts and cuts the cause as it does the message", () => {
		const cause = new Error(
			`fetch https://x:ghp_abc123def456@example.com/r.git key=sekrit failed ${"y".repeat(400)}`,
		);
		const line = failureLine({
			method: "GET",
			route: "/api/r/:id/chapters",
			reviewId: "01abc",
			status: 500,
			error: new Error("Outer.", { cause }),
			accessKey: "sekrit",
		});
		expect(line).toMatch(
			/\(cause: Error: fetch <url> key=<redacted> failed y+…\)$/,
		);
		expect(line).not.toMatch(/ghp_|sekrit|example\.com/);
		const tail = line.slice(line.indexOf("(cause: Error: ") + 15, -1);
		expect(tail.length).toBe(MAX_MESSAGE + 1);
	});

	it("cuts the access key standing alone in a cause", () => {
		const line = failureLine({
			method: "GET",
			route: "/api/r/:id/chapters",
			reviewId: "01abc",
			status: 500,
			error: new Error("Outer.", { cause: new Error("no ref sekrit here") }),
			accessKey: "sekrit",
		});
		expect(line).toMatch(/\(cause: Error: no ref <key> here\)$/);
		expect(line).not.toContain("sekrit");
	});

	it("never throws: a cause or an error it can't read prints unreadable", () => {
		const noProto = Object.create(null);
		const throwsToString = {
			toString() {
				throw new Error("no");
			},
		};
		const throwsMessage = new Error("x");
		Object.defineProperty(throwsMessage, "message", {
			get() {
				throw new Error("no");
			},
		});
		const numberMessage = new Error("x");
		Object.defineProperty(numberMessage, "message", { value: 42 });
		const line = (error: unknown) =>
			failureLine({
				method: "GET",
				route: "/api/r/:id/chapters",
				reviewId: "01abc",
				status: 500,
				error,
			});
		for (const bad of [noProto, throwsToString, throwsMessage, numberMessage]) {
			expect(line(new Error("Outer.", { cause: bad }))).toBe(
				"crb: GET /api/r/:id/chapters 500 Error review 01abc: Outer. (cause: unreadable)",
			);
			expect(line(bad)).toBe(
				"crb: GET /api/r/:id/chapters 500 unreadable review 01abc",
			);
		}
	});

	it("never prints the access key, a URL, a token, or a review id that isn't one", () => {
		const line = failureLine({
			method: "GET",
			route: "/api/r/:id/threads",
			reviewId: "<script>",
			status: 502,
			error: new GhError(
				"fetch https://user:ghp_ABCDEF0123456789@github.com/o/r?key=k3y failed; key=k3y token=abc Authorization: Bearer abcdefghijkl k3y github_pat_XYZ123 \u001b[31m",
			),
			accessKey: "k3y",
		});
		for (const secret of [
			"k3y",
			"ghp_",
			"github_pat_",
			"github.com",
			"abcdefghijkl",
			"token=abc",
			"<script>",
			"\u001b",
		]) {
			expect(line).not.toContain(secret);
		}
		expect(line).toContain("fetch <url> failed");
	});

	it("cuts out a credential before a host with no scheme, a Bearer: value, and every line break or control character (C1, U+2028/9, NEL)", () => {
		const line = redact(
			"fetch x-access-token:abcdEFGH1234@github.com/o/r failed; Authorization: Bearer: abcdefghijklmnop; a\u2028forged line\u2029b\u0085c\u009b31md",
		);
		for (const secret of [
			"abcdEFGH1234",
			"x-access-token",
			"abcdefghijklmnop",
		]) {
			expect(line).not.toContain(secret);
		}
		expect(line).toMatch(/<credentials>@github\.com/);
		expect(line).not.toMatch(/[\u0080-\u009f\u2028\u2029]/);
		// A line break ends the line: what follows never shows as a line of its own.
		expect(line).not.toContain("forged line");
		// Paths stay: they say where.
		expect(redact("git failed in /home/x/.cache/carbonless/repos/o/r")).toBe(
			"git failed in /home/x/.cache/carbonless/repos/o/r",
		);
		expect(redact("a\u009b31mb")).toBe("a 31mb");
	});

	it("cuts a long message", () => {
		expect(redact("x".repeat(MAX_MESSAGE * 2))).toHaveLength(MAX_MESSAGE + 1);
	});
});

describe("redact on long text (CAR-581)", () => {
	const LONG = 32_000;

	it("finds the secrets at the start, inside and at the end of a 32,000-character token", () => {
		const x = "x".repeat(LONG);
		expect(redact(`ghp_abc123${x} after`)).toBe("<token> after");
		expect(redact(`user:pw${x}@example.com`)).toBe("<credentials>@example.com");
		expect(redact(`${x}:sekrit@example.com`)).toBe("<credentials>@example.com");
		expect(redact(`${x}://example.com/sekrit`)).toBe("<url>");
		expect(redact(`https://example.com/${x}/sekrit after`)).toBe("<url> after");
		expect(redact(`Bearer ${x}sekrit after`)).toBe("Bearer <redacted> after");
		expect(redact(`Bearer${" ".repeat(LONG)}sekritsekrit`)).toBe(
			"Bearer <redacted>",
		);
		expect(redact(`${"/".repeat(LONG)}user:sekrit@example.com`)).not.toContain(
			"sekrit",
		);
	});

	// Each input was quadratic in one pattern: 4x the text took 16x the CPU
	// (0.8-3.9 s at 32,000 characters).
	it.each([
		["one unbroken word (the credentials pattern)", "x"],
		["dotted words (the URL pattern)", "a."],
		["colons (the credentials pattern)", "a:"],
		["spaces after a scheme word (the Authorization pattern)", " "],
	])(
		"takes CPU linear in %s",
		(_, unit) => {
			const text = (length: number) =>
				`bearer${unit.repeat(length / unit.length)}!`;
			const whole = text(LONG);
			const quarter = text(LONG / 4);
			const { ratio } = bestCpuRatio(
				() => redact(whole),
				() => {
					for (let i = 0; i < 4; i++) redact(quarter);
				},
			);
			expect(ratio).toBeLessThan(2);
		},
		60_000,
	);

	it("redacts what the plain patterns redact, on 20,000 generated lines", () => {
		// The patterns as first written: quadratic, but easy to read.
		const plain = (line: string) =>
			line
				.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
				.replace(
					/\b(key|token|access_token|password|secret|auth)=[^\s&]+/gi,
					"$1=<redacted>",
				)
				.replace(/[^\s/@:]+:[^\s/@]+@(?=[A-Za-z0-9.-])/g, "<credentials>@")
				.replace(/\b(gh[opsur]_|github_pat_)[A-Za-z0-9_]+/g, "<token>")
				.replace(
					/\b(bearer|basic|token)\s*[:=]?\s*[A-Za-z0-9._~+/=-]{8,}/gi,
					"$1 <redacted>",
				)
				.trim();
		const pieces =
			"a|Z|7|_|-|+|.|:|::|/|//|://|@|=|&|~|é| |  |\t|https|git+ssh|9p|user|bearer|Basic|token|key=|ghp_|github_pat_|s3kritValue".split(
				"|",
			);
		const different: { line: string; expected: string; got: string }[] = [];
		let seed = 581;
		const below = (n: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return Math.floor((seed / 2 ** 32) * n);
		};
		for (let i = 0; i < 20_000; i++) {
			// Short enough that the cut at MAX_MESSAGE never hides a difference.
			const line = Array.from(
				{ length: 1 + below(14) },
				() => pieces[below(pieces.length)],
			).join("");
			const expected = plain(line).replace(/\t/g, " ");
			const got = redact(line);
			if (got !== expected) different.push({ line, expected, got });
		}
		expect(different).toEqual([]);
	});
});

describe("FailureLog", () => {
	it("logs the same failure (review, route, status, class) once a minute, then says how many it left out", () => {
		const lines: string[] = [];
		let now = 1_000_000;
		const log = new FailureLog(
			(l) => lines.push(l),
			() => now,
		);
		const failure = (reviewId: string, error: Error) => ({
			method: "GET",
			route: "/api/r/:id/placements",
			reviewId,
			status: 500,
			error,
		});
		log.log(failure("r1", new GitError("one")));
		log.log(failure("r1", new GitError("two")));
		log.log(failure("r1", new GitError("three")));
		// Another review, another class: their own lines.
		log.log(failure("r2", new GitError("other review")));
		log.log(failure("r1", new GhError("gh down")));
		expect(lines).toHaveLength(3);
		now += FAILURE_LOG_WINDOW_MS - 1;
		log.log(failure("r1", new GitError("four")));
		expect(lines).toHaveLength(3);
		now += 1;
		log.log(failure("r1", new GitError("five")));
		expect(lines).toHaveLength(4);
		expect(lines[3]).toContain(
			": five (and 3 more like it in the last minute)",
		);
	});
});
