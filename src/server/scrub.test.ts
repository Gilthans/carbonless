import { describe, expect, it } from "vitest";
import { ERROR_LINE_MAX, errorLine } from "./scrub";

describe("errorLine", () => {
	it("is the first non-empty line, or the fatal/error one", () => {
		expect(errorLine("\n\n  first\nsecond\n")).toBe("first");
		expect(
			errorLine("warning: redirecting to x\nhint: y\nfatal: the cause\n"),
		).toBe("fatal: the cause");
		expect(errorLine("error: RPC failed\nfatal: early EOF\n")).toBe(
			"error: RPC failed",
		);
		expect(errorLine(Buffer.from("fatal: bytes\r\n"))).toBe("fatal: bytes");
	});

	it("is undefined when nothing was printed", () => {
		expect(errorLine("")).toBeUndefined();
		expect(errorLine(" \r\n\t\n")).toBeUndefined();
	});

	it("drops a progress line's carriage returns and control characters", () => {
		expect(errorLine("Receiving 10%\rReceiving 20%\rfatal: cut\n")).toBe(
			"fatal: cut",
		);
		expect(errorLine("\u001b[31mred\u001b[0m text")).toBe("[31mred [0m text");
	});

	it("removes credentials: URL userinfo, tokens however short, query keys", () => {
		const line = errorLine(
			"fatal: unable to access 'https://me:s3cretpass@github.com/a/b.git/': 403",
		);
		expect(line).toBe(
			"fatal: unable to access 'https://[removed]@github.com/a/b.git/': 403",
		);
		for (const token of [
			"ghp_short1",
			"gho_abc",
			`ghs_${"x".repeat(36)}`,
			"github_pat_11AB_cd",
		]) {
			expect(errorLine(`fatal: bad ${token} here`)).toBe(
				"fatal: bad [removed] here",
			);
		}
		expect(errorLine("GET /x?access_token=abcd1234&y=1 failed")).toBe(
			"GET /x?access_token=[removed]&y=1 failed",
		);
		expect(errorLine("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).toBe(
			"Authorization: Bearer [removed]",
		);
	});

	it("is capped, never half a surrogate pair", () => {
		const long = errorLine(`fatal: ${"😀".repeat(300)}`) as string;
		expect(Array.from(long)).toHaveLength(ERROR_LINE_MAX);
		expect(long.endsWith("…")).toBe(true);
		expect(long).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	});
});
