import { describe, expect, it } from "vitest";
import { factOf } from "./useSourceFacts";

const query = (over: object) => over as never;

describe("factOf", () => {
	it("a query with an answer is ready, whatever a later background read did", () => {
		expect(
			factOf(
				query({ isError: true, error: new Error("boom"), data: 5 }),
				(d: number) => d,
			),
		).toEqual({ state: "ready", value: 5 });
	});

	it("a failed read with no answer is failed with its reason; none yet is pending", () => {
		expect(
			factOf(
				query({ isError: true, error: new Error("boom"), data: undefined }),
				(d: number) => d,
			),
		).toEqual({ state: "failed", reason: "boom" });
		expect(
			factOf(query({ isError: false, data: undefined }), (d: number) => d),
		).toEqual({
			state: "pending",
		});
	});
});
