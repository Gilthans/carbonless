import { describe, expect, it } from "vitest";
import { runsExtension } from "./e2e-args.mjs";

describe("runsExtension", () => {
	it("the whole suite, or a shard of it, runs the extension's project", () => {
		expect(runsExtension([])).toBe(true);
		expect(runsExtension(["--shard=2/4"])).toBe(true);
		expect(runsExtension(["--shard", "2/4", "-g", "a title"])).toBe(true);
	});

	it("extension specs do, crb's own e2e specs alone don't", () => {
		expect(runsExtension(["extension/e2e"])).toBe(true);
		expect(
			runsExtension(["e2e/files.spec.ts", "extension/e2e/link.spec.ts"]),
		).toBe(true);
		expect(runsExtension(["e2e/files.spec.ts", "e2e/home.spec.ts"])).toBe(
			false,
		);
		// An option's value is no file filter.
		expect(
			runsExtension(["e2e/files.spec.ts", "-g", "link", "--repeat-each", "5"]),
		).toBe(false);
	});

	it("a --project list without extension doesn't", () => {
		expect(runsExtension(["--project=chromium"])).toBe(false);
		expect(runsExtension(["--project", "phone", "extension/e2e"])).toBe(false);
		expect(runsExtension(["--project=chromium", "--project=extension"])).toBe(
			true,
		);
		expect(runsExtension(["extension/e2e", "--project", "extension"])).toBe(
			true,
		);
	});
});
