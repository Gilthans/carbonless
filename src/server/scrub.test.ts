import { describe, expect, it } from "vitest";
import { bestCpuRatio, repeat } from "../../test/cpu";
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

describe("scrubText's gaps closed (reviews of CAR-548 and CAR-447)", () => {
	it.each([
		["Authorization: Basic dXNlcjpzZWNyZXQ=", "Authorization: Basic [removed]"],
		["authorization=abcdef0123456789", "authorization=[removed]"],
		[
			"Authorization: Bearer x.y.z, next",
			"Authorization: Bearer [removed], next",
		],
		["auth basic YWJjOmRlZmdoaQ== sent", "auth basic [removed] sent"],
		[`GH_TOKEN_ghp_${"Ab1".repeat(12)} set`, "GH_TOKEN_[removed] set"],
		[`using glpat-${"x1Y".repeat(7)} now`, "using [removed] now"],
		[
			"fetch https://me:pa/ss@github.com/a/b.git failed",
			"fetch https://[removed]@github.com/a/b.git failed",
		],
		[
			"cloning me:s3cret@example.com/a.git",
			"cloning [removed]@example.com/a.git",
		],
		["password: hunter2 given", "password: [removed] given"],
		["PASSWORD=hunter2", "PASSWORD=[removed]"],
		["secret=abc auth=def", "secret=[removed] auth=[removed]"],
		[
			'body {"token":"abc\\"def","name":"x"}',
			'body {"token":"[removed]","name":"x"}',
		],
		[
			'{"api_key": "k1", "client_secret":"s2"}',
			'{"api_key": "[removed]", "client_secret":"[removed]"}',
		],
	])("%s", (input, out) => {
		expect(scrubText(input, [])).toBe(out);
		expect(errorLine(input)).toBe(out);
	});

	it.each([
		// Round 2: a prefixed name, quoted values, headers, `@` in a password.
		["client_secret=abc", "client_secret=[removed]"],
		["export GITHUB_TOKEN=abc123xyz", "export GITHUB_TOKEN=[removed]"],
		[
			"aws_secret_access_key = wJalr/K7MDENG",
			"aws_secret_access_key = [removed]",
		],
		["token='abc def' next", "token=[removed] next"],
		['password="a b" next', "password=[removed] next"],
		["{'token': 'abc'}", "{'token': '[removed]'}"],
		["x-api-key: abc123", "x-api-key: [removed]"],
		["X-GitHub-Token: abcdef", "X-GitHub-Token: [removed]"],
		[
			"fetch https://user:p@ss@github.com/o/r",
			"fetch https://[removed]@github.com/o/r",
		],
	])("%s", (input, out) => {
		expect(scrubText(input, [])).toBe(out);
		expect(errorLine(input)).toBe(out);
	});

	it("an error line is scrubbed whole before it is split or cut", () => {
		// A `\r` inside a URL's credentials: the line ends before the host.
		expect(errorLine("fatal: https://u:s3cretpw\r@host/x")).toBe(
			"fatal: https://[removed]",
		);
		// A value on the next line.
		expect(errorLine("fatal: password:\nhunter2")).toBe("fatal: password:");
		expect(errorLine("noise\nerror: password:\n  hunter2")).toBe(
			"error: password:",
		);
		// A host:port at a line's end stays.
		expect(
			errorLine("fatal: unable to connect to https://github.com:443"),
		).toBe("fatal: unable to connect to https://github.com:443");
		// BoundedText cut a URL's credentials off from their host.
		const t = new BoundedText(32);
		t.push(Buffer.from(`fatal: https://user:hunter2hunter2@host/\n`));
		for (let i = 0; i < 40; i++) t.push(Buffer.from("warning: w\n"));
		const line = errorLine(t.text());
		expect(line).toBe("fatal: https://[removed]");
		expect(line).not.toContain("hunter");
	});

	it.each([
		[
			"open http://h/r/x#key=s3cr3tk3y now",
			"open http://h/r/x#key=[removed] now",
		],
		[
			"open http://h/r/x#a=1&key=s3cr3tk3y",
			"open http://h/r/x#a=1&key=[removed]",
		],
	])("a fragment's key: %s", (input, out) => {
		expect(scrubText(input, [])).toBe(out);
	});

	it("an error line drops a URL's whole query and fragment", () => {
		expect(
			errorLine(
				"fatal: unable to access 'https://h/r.git/?x=1&sig=abc#k=v': 403",
			),
		).toBe("fatal: unable to access 'https://h/r.git/': 403");
		expect(errorLine("open http://h/r/x#key=s3cr3tk3y now")).toBe(
			"open http://h/r/x now",
		);
	});

	it("leaves plain words, ssh remotes and plain URLs alone", () => {
		for (const text of [
			"Basic authentication failed",
			"Basic Authentication required",
			"fatal: unable to access 'https://github.com/a/b.git/': 403",
			"see https://host:8080/x for more",
			"fatal: could not read from git@github.com:acme/widget.git",
			"gh auth login",
			"error: authentication required",
			'{"key":"service.name","value":{"stringValue":"crb"}}',
			"at 12:30 the token expired",
			// Refs, refspecs and paths that hold a secret's name (round 2).
			"fatal: invalid refspec 'car-12-auth:car-12-auth'",
			"error: refspec refs/heads/fix-token:refs/heads/fix-token",
			"fatal: src/token=1.ts not found",
			"error: src/auth/token.ts: does not exist in index",
			"fatal: 'main:src/auth.ts' is outside repository",
			"error: tokenizer failed at line 3",
		]) {
			expect(scrubText(text, [])).toBe(text);
		}
	});

	// Each rule one linear pass: an input 4x as large costs about 4 runs of
	// the quarter (limit 2.5, as markdownEscape's: test/cpu.ts).
	it.each([
		["a long quoted word", (k: number) => `"${"a".repeat(40_000 * k)}"`],
		["many quoted words", (k: number) => '"abc",'.repeat(8000 * k)],
		[
			"a long user:… with no host",
			(k: number) => `${"a".repeat(20_000 * k)}:${"b".repeat(20_000 * k)}`,
		],
		["many name: pairs", (k: number) => "tokenx: a ".repeat(5000 * k)],
		["many scheme:// starts", (k: number) => "x://a:b".repeat(6000 * k)],
		// Quadratic before CAR-548's round: a scheme's or an option's name
		// read to the end of the run from each of its starts.
		["a long run of words and dashes", (k: number) => "a-".repeat(20_000 * k)],
		["a long run of -key", (k: number) => "-key".repeat(8000 * k)],
	])("stays linear on %s", (_name, body) => {
		const full = body(4);
		const quarter = body(1);
		const { ratio } = bestCpuRatio(
			() => scrubText(full, []),
			repeat(4, () => scrubText(quarter, [])),
			3,
		);
		expect(ratio).toBeLessThan(2.5);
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

	it("keeps a line the cut falls exactly at the start of", () => {
		const t = new BoundedText(32);
		t.push(Buffer.from("head".padEnd(32, "-")));
		t.push(Buffer.from(`${"x".repeat(31)}\n`));
		t.push(Buffer.from("fatal: exactly at start of tail\n"));
		expect(t.text().endsWith("\n…\nfatal: exactly at start of tail\n")).toBe(
			true,
		);
	});

	it("keeps a tail of one long line, cut", () => {
		const t = new BoundedText(16);
		t.push(Buffer.from("h".repeat(16)));
		t.push(Buffer.from(`${"z".repeat(40)}`));
		expect(t.text()).toBe(`${"h".repeat(16)}\n…\n${"z".repeat(16)}`);
	});

	it("never ends the head, or starts the tail, in half a character", () => {
		const t = new BoundedText(6);
		t.push(Buffer.from("aaaaaé")); // é is 2 bytes: the 6th byte is half
		t.push(Buffer.from(`${"é".repeat(20)}\nlast\n`));
		const text = t.text();
		expect(text).not.toContain("\uFFFD");
		expect(text.startsWith("aaaaa\n…\n")).toBe(true);
	});

	it("keeps a character split across chunks whole", () => {
		const bytes = Buffer.from("é");
		const t = new BoundedText(64);
		t.push(bytes.subarray(0, 1));
		t.push(bytes.subarray(1));
		expect(t.text()).toBe("é");
	});
});
