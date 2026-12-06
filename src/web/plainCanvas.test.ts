import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PLAIN_CANVAS_PATH } from "./plainCanvas";

const read = (file: string) =>
	readFileSync(resolve(import.meta.dirname, file), "utf8");

describe("plain canvas path (CAR-400)", () => {
	it("index.html's first-paint script uses the same expression", () => {
		expect(read("index.html")).toContain(
			`if (${PLAIN_CANVAS_PATH.toString()}.test(location.pathname))`,
		);
	});

	it("matches a review's Files changed, and no other page", () => {
		for (const path of ["/r/01abc/files", "/r/01abc/files/"])
			expect(PLAIN_CANVAS_PATH.test(path), path).toBe(true);
		for (const path of [
			"/",
			"/settings",
			"/r/01abc",
			"/r/01abc/",
			"/r/01abc/verdict",
			"/r/01abc/files/x",
			"/pr/acme/widget/7",
			"/r/files",
		])
			expect(PLAIN_CANVAS_PATH.test(path), path).toBe(false);
	});

	it("follows the router: Files changed is /files under the review's /r/$id", () => {
		const router = read("router.tsx");
		expect(router).toMatch(/path: "\/r\/\$id"/);
		expect(router).toMatch(
			/getParentRoute: \(\) => reviewRoute,\s*path: "\/files"/,
		);
	});
});
