import { describe, expect, it } from "vitest";
import type { ReviewThread } from "../../shared/types";
import { type FilePlacement, threadsOnLines } from "./threadPlacement";

type T = ReviewThread;
/** A thread as far as the placement's lists go: its id. */
const t = (id: string): T => ({ id }) as unknown as T;

/** A placement with threads on lines, in a gap and only in the header. */
function placement(): FilePlacement<T> {
	return {
		end: new Map([
			["n:3" as never, [t("a")]],
			["n:9" as never, [t("b"), t("a")]],
		]),
		covered: new Set(),
		marks: new Map(),
		spansShown: new Set(),
		gaps: new Map([[0, [t("c")]]]),
		gapTargets: new Map(),
		header: [
			{ thread: t("file"), reason: "file" },
			{ thread: t("away"), reason: "unplaced" },
		],
		fates: [],
	} as unknown as FilePlacement<T>;
}

describe("threadsOnLines (a Mermaid diagram's chip, CAR-436)", () => {
	it("the threads Text places on a line or in a gap, once each, in order; never a header-only one", () => {
		expect(threadsOnLines(placement())).toEqual(["a", "b", "c"]);
	});

	it("none on lines: none", () => {
		const p = placement();
		p.end.clear();
		p.gaps.clear();
		expect(threadsOnLines(p)).toEqual([]);
	});
});
