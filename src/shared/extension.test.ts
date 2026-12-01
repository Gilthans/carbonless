import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EXTENSION_ID, keyDigest } from "./extension";

describe("keyDigest", () => {
	it("is the first 16 hex digits of the key's sha256", async () => {
		const key = "s3cr3t_key-ü";
		const want = createHash("sha256").update(key).digest("hex").slice(0, 16);
		expect(await keyDigest(key)).toBe(want);
	});

	it("differs between keys", async () => {
		expect(await keyDigest("a")).not.toBe(await keyDigest("b"));
	});
});

it("EXTENSION_ID is 32 letters a-p (Chrome's ID alphabet)", () => {
	expect(EXTENSION_ID).toMatch(/^[a-p]{32}$/);
});
