import { describe, expect, it } from "vitest";
import { BoundedText, ERROR_LINE_MAX, errorLine, scrubText } from "./scrub";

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

describe("scrubText's gaps closed (review)", () => {
	it.each([
		["Authorization: Basic dXNlcjpzZWNyZXQ=", "Authorization: Basic [removed]"],
		["auth basic YWJjOmRlZmdoaQ== sent", "auth basic [removed] sent"],
		[`GH_TOKEN_ghp_${"Ab1".repeat(12)} set`, "GH_TOKEN_[removed] set"],
		[
			"fetch https://me:pa/ss@github.com/a/b.git failed",
			"fetch https://[removed]@github.com/a/b.git failed",
		],
		[
			"open http://h/r/x#key=s3cr3tk3y now",
			"open http://h/r/x#key=[removed] now",
		],
		[
			"open http://h/r/x#a=1&key=s3cr3tk3y",
			"open http://h/r/x#a=1&key=[removed]",
		],
	])("%s", (input, out) => {
		expect(scrubText(input, [])).toBe(out);
		expect(errorLine(input)).toBe(out);
	});

	it("leaves plain words and plain URLs alone", () => {
		for (const text of [
			"Basic authentication failed",
			"Basic Authentication required",
			"fatal: unable to access 'https://github.com/a/b.git/': 403",
			"see https://host:8080/x for more",
		]) {
			expect(scrubText(text, [])).toBe(text);
		}
	});
});

describe("BoundedText", () => {
	it("keeps all of a short output", () => {
		const t = new BoundedText(16);
		t.push(Buffer.from("fatal: "));
		t.push(Buffer.from("short\n"));
		expect(t.text()).toBe("fatal: short\n");
	});

	it("keeps the head and the tail's whole lines, never what's between", () => {
		const t = new BoundedText(32);
		t.push(Buffer.from("warning: first one\n"));
		for (let i = 0; i < 100; i++) t.push(Buffer.from(`warning: noise ${i}\n`));
		t.push(Buffer.from("fatal: late cause\n"));
		const text = t.text();
		expect(text.startsWith("warning: first one\n")).toBe(true);
		expect(text).toContain("fatal: late cause");
		expect(text).not.toContain("noise 50");
		expect(Buffer.byteLength(text)).toBeLessThan(32 * 2 + 8);
		expect(errorLine(text)).toBe("fatal: late cause");
	});

	it("keeps a character split across chunks whole", () => {
		const bytes = Buffer.from("é");
		const t = new BoundedText(64);
		t.push(bytes.subarray(0, 1));
		t.push(bytes.subarray(1));
		expect(t.text()).toBe("é");
	});
});
