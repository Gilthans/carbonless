import { describe, expect, it } from "vitest";
import { pageEntryOf } from "./pageBuild";

describe("pageEntryOf (CAR-544)", () => {
	it("is a built page's module entry, whatever the attributes' order", () => {
		const html = `<head><script>if (x) y();</script></head><body>
<script type="module" crossorigin src="/assets/index-CSZYUn88.js"></script></body>`;
		expect(pageEntryOf(html)).toBe("/assets/index-CSZYUn88.js");
		expect(
			pageEntryOf('<script src="/assets/index-a.js" type="module"></script>'),
		).toBe("/assets/index-a.js");
		// HTML's tags and attributes are any case.
		expect(
			pageEntryOf('<SCRIPT TYPE="module" SRC="/assets/index-b.js"></SCRIPT>'),
		).toBe("/assets/index-b.js");
	});

	it("is null for a page that isn't built: the dev server's, a test's", () => {
		expect(
			pageEntryOf('<script type="module" src="./main.tsx"></script>'),
		).toBeNull();
		expect(pageEntryOf("<html><head></head><p>spa</p>")).toBeNull();
		// A classic script is no entry.
		expect(pageEntryOf('<script src="/assets/old.js"></script>')).toBeNull();
	});
});
