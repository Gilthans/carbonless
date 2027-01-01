import { beforeEach, describe, expect, it } from "vitest";
import { dropTriageAsk, markTriageAsk, takeTriageAsk } from "./triageAsk";

const HEAD = "a".repeat(40);
const PROMPT = "Triage this PR.\nBe strict about migrations.";

describe("a triage ask (CAR-604)", () => {
	beforeEach(dropTriageAsk);

	it("a send that still holds the prompt's first line carries the head, once", () => {
		markTriageAsk(PROMPT, HEAD);
		expect(
			takeTriageAsk("Look at the retries\nTriage this PR. Please."),
		).toEqual({ head: HEAD });
		expect(takeTriageAsk(PROMPT)).toBeUndefined();
	});

	it("a send without that line carries none, and takes the mark", () => {
		markTriageAsk(PROMPT, HEAD);
		expect(takeTriageAsk("Be strict about migrations.")).toBeUndefined();
		expect(takeTriageAsk(PROMPT)).toBeUndefined();
	});

	it("the same words typed without the button carry none", () => {
		expect(takeTriageAsk(PROMPT)).toBeUndefined();
	});

	it("a prompt that starts with blank lines is known by its first words", () => {
		markTriageAsk(`\n  \n${PROMPT}`, HEAD);
		expect(takeTriageAsk("Something else")).toBeUndefined();
		markTriageAsk(`\n  \n${PROMPT}`, HEAD);
		expect(takeTriageAsk(PROMPT)).toEqual({ head: HEAD });
	});

	it("leaving the review forgets it", () => {
		markTriageAsk(PROMPT, HEAD);
		dropTriageAsk();
		expect(takeTriageAsk(PROMPT)).toBeUndefined();
	});
});
