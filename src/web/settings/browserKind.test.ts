import { devices } from "@playwright/test";
import { describe, expect, it } from "vitest";
import { browserKind } from "./browserKind";

const CHROME_MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FIREFOX =
	"Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
const SAFARI_MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const EDGE =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";

describe("browserKind", () => {
	it("desktop Chrome and other Chromium browsers can install it", () => {
		expect(browserKind({ userAgent: CHROME_MAC })).toBe("chrome");
		expect(browserKind({ userAgent: EDGE })).toBe("chrome");
		expect(
			browserKind({ userAgent: CHROME_MAC, userAgentData: { mobile: false } }),
		).toBe("chrome");
	});

	it("Playwright's desktop project is Chrome", () => {
		expect(
			browserKind({ userAgent: devices["Desktop Chrome"].userAgent }),
		).toBe("chrome");
	});

	it("a phone is mobile, from its UA or its hints, at any width", () => {
		expect(browserKind({ userAgent: IPHONE })).toBe("mobile");
		expect(
			browserKind({ userAgent: CHROME_MAC, userAgentData: { mobile: true } }),
		).toBe("mobile");
	});

	it("Playwright's phone project is mobile, though its hints may say desktop", () => {
		expect(
			browserKind({
				userAgent: devices["Pixel 7"].userAgent,
				userAgentData: { mobile: false },
			}),
		).toBe("mobile");
	});

	it("Firefox and Safari on a desktop are other", () => {
		expect(browserKind({ userAgent: FIREFOX })).toBe("other");
		expect(browserKind({ userAgent: SAFARI_MAC })).toBe("other");
	});
});
