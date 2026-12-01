import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { extensionSpecs, runsExtension } from "./e2e-args.mjs";

// As Playwright sees them: absolute paths. Names that collide with crb's
// own specs, to check the matching itself (Playwright tests a filter as a
// regex against the whole path).
const SPECS = [
	"/repo/extension/e2e/update.spec.ts",
	"/repo/extension/e2e/ext-link.spec.ts",
];
const runs = (...args: string[]) => runsExtension(args, SPECS);

describe("runsExtension", () => {
	it("the whole suite, or a shard of it, runs the extension's project", () => {
		expect(runs()).toBe(true);
		expect(runs("--shard=2/4")).toBe(true);
		expect(runs("--shard", "2/4", "-g", "a title")).toBe(true);
	});

	it("a filter runs it when it matches an extension spec as Playwright matches", () => {
		expect(runs("extension/e2e")).toBe(true);
		expect(runs("e2e/files.spec.ts", "extension/e2e/ext-link.spec.ts")).toBe(
			true,
		);
		// A regex on the whole path: e2e/update.spec.ts is in
		// extension/e2e/update.spec.ts too.
		expect(runs("e2e/update.spec.ts")).toBe(true);
		expect(runs("e2e/update.spec.ts:39")).toBe(true);
		// Case-insensitive, and the /re/ form.
		expect(runs("EXT-LINK")).toBe(true);
		expect(runs("/ext-.*\\.spec/")).toBe(true);
		expect(runs("link")).toBe(true);
	});

	it("crb's own spec filters that match no extension spec don't", () => {
		expect(runs("e2e/files.spec.ts", "e2e/home.spec.ts")).toBe(false);
		expect(runs("e2e/files.spec.ts:12")).toBe(false);
		// An option's value is no file filter.
		expect(runs("e2e/files.spec.ts", "-g", "link", "--repeat-each", "5")).toBe(
			false,
		);
	});

	it("`.` matches any one character, as in Playwright's regex", () => {
		expect(runs("ext.link")).toBe(true);
		expect(runs("e2e/update.spec.ts".replace("/", "."))).toBe(true);
		expect(runs("ext.link.spec.tsx")).toBe(false);
	});

	it("a filter with other regex syntax may match anything: it builds", () => {
		expect(runs("e2e/(files")).toBe(true);
		expect(runs("e2e/files\\.spec")).toBe(true);
		expect(runs("e2e/(files|home)")).toBe(true);
		expect(runs("^nothing$")).toBe(true);
		expect(runs("/e2e\\/files/")).toBe(true);
	});

	it("a --project list without extension doesn't", () => {
		expect(runs("--project=chromium")).toBe(false);
		expect(runs("--project", "phone", "extension/e2e")).toBe(false);
		expect(runs("--project=chromium", "--project=extension")).toBe(true);
		expect(runs("extension/e2e", "--project", "extension")).toBe(true);
	});

	it("this tree: the extension's specs have names no crb spec filter reaches", () => {
		const specs = extensionSpecs();
		expect(specs.length).toBeGreaterThan(0);
		for (const spec of specs) expect(basename(spec)).toMatch(/^ext-/);
		expect(runsExtension(["e2e/update.spec.ts"])).toBe(false);
		expect(runsExtension(["e2e/extension-settings.spec.ts"])).toBe(false);
		expect(runsExtension(["extension/e2e/ext-update.spec.ts"])).toBe(true);
	});
});
