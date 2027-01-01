import { describe, expect, it } from "vitest";
import { linkLabel } from "./linkLabel";

const of = (link: string) => {
	const { host, rest } = linkLabel(link);
	return host + rest;
};
const RAW =
	"https://raw.githubusercontent.com/acme/gallery/refs/heads/base/triage/docs/images";

describe("linkLabel", () => {
	it("a short address reads whole, without its scheme; a bare host is the host alone", () => {
		expect(of("https://example.com/runs/7")).toBe("example.com/runs/7");
		expect(of("https://example.com")).toBe("example.com");
		expect(of("https://example.com/")).toBe("example.com");
		expect(of("http://example.com:8080/a")).toBe("example.com:8080/a");
	});

	it("a long one keeps its host and its last part: two that differ only there read differently", () => {
		expect(of(`${RAW}/holds-before.svg`)).toBe(
			"raw.githubusercontent.com/…/holds-before.svg",
		);
		expect(of(`${RAW}/holds-after.svg`)).toBe(
			"raw.githubusercontent.com/…/holds-after.svg",
		);
	});

	it("a trailing slash keeps the part before it", () => {
		expect(of(`${RAW}/before/`)).toBe("raw.githubusercontent.com/…/before/");
	});

	it("a query and a fragment are part of the end", () => {
		expect(of("https://example.com/?q=1")).toBe("example.com/?q=1");
		expect(of(`${RAW}/dash?panel=4#top`)).toBe(
			"raw.githubusercontent.com/…/dash?panel=4#top",
		);
		// A slash in one is no part of the path.
		expect(of(`${RAW}/dash?from=a/b`)).toBe(
			"raw.githubusercontent.com/…/dash?from=a/b",
		);
	});

	it("a very long last part is cut in its middle, its end kept", () => {
		const label = of(`${RAW}/${"a".repeat(1900)}-before.svg`);
		expect(label).toMatch(
			/^raw\.githubusercontent\.com\/…\/a+…a+-before\.svg$/,
		);
		expect(label.length).toBeLessThan(75);
		// Alone in its path too.
		expect(of(`https://example.com/${"b".repeat(100)}.png`)).toMatch(
			/^example\.com\/b+…b+\.png$/,
		);
	});

	it("a very long host is cut at its start: its end says whose it is", () => {
		const label = of(`https://example.com.${"a.".repeat(60)}evil.test/x`);
		expect(label).toMatch(/^….*\.evil\.test\/x$/);
		expect(label).not.toContain("example.com");
	});

	it("nothing is decoded: an encoded slash, dot or mark stays as it is written", () => {
		expect(of("https://example.com/a%2Fb%2Ec")).toBe("example.com/a%2Fb%2Ec");
		expect(of(`${RAW}/x%2F%2Fgithub.com%2Fy`)).toBe(
			"raw.githubusercontent.com/…/x%2F%2Fgithub.com%2Fy",
		);
	});

	it("bidi and invisible characters never reach the label raw", () => {
		expect(of("https://example.com/a\u202egvs.exe?q=\u2066")).toBe(
			"example.com/a%E2%80%AEgvs.exe?q=%E2%81%A6",
		);
		// No address at all: what was sent, without them.
		expect(of("not a url \u202eabc")).toBe("not a url abc");
	});

	it("the host is the one it opens: not a login before an @, a backslash's, or a look-alike in letters", () => {
		expect(of("https://github.com@evil.test/x")).toBe("evil.test/x");
		expect(of("https://evil.test\\@github.com/x")).toBe(
			"evil.test/@github.com/x",
		);
		expect(of("https://gіthub.com/x")).toMatch(/^xn--/);
	});

	it("an address with no host reads as sent", () => {
		expect(of("javascript:alert(1)")).toBe("javascript:alert(1)");
	});
});
