// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
	type MergeReadState,
	mergeFailedEarly,
	useMergeReask,
} from "./mergeReask";

const ok = (at: number): MergeReadState => ({
	isError: false,
	errorUpdatedAt: 0,
	data: {},
	dataUpdatedAt: at,
});
const httpError = (at: number): MergeReadState => ({
	isError: true,
	errorUpdatedAt: at,
	dataUpdatedAt: 0,
});
/** A reopening review's failure: 200 with `error` (reopenReads.ts). */
const answeredError = (at: number): MergeReadState => ({
	isError: false,
	errorUpdatedAt: 0,
	data: { error: "GitHub couldn't be read" },
	dataUpdatedAt: at,
});

describe("mergeFailedEarly (CAR-594)", () => {
	it.each([
		["an HTTP error", httpError],
		["an answer carrying error", answeredError],
	])("%s before the session's first answer: asked again", (_, failed) => {
		expect(mergeFailedEarly(failed(10), 20)).toBe(true);
	});

	it.each([
		["an HTTP error", httpError],
		["an answer carrying error", answeredError],
	])("%s after it: not asked again (its own pace does)", (_, failed) => {
		expect(mergeFailedEarly(failed(30), 20)).toBe(false);
	});

	it("no session answer yet, or a good answer: nothing", () => {
		expect(mergeFailedEarly(httpError(10), 0)).toBe(false);
		expect(mergeFailedEarly(ok(10), 20)).toBe(false);
		expect(mergeFailedEarly({ ...ok(10), data: { error: "" } }, 20)).toBe(
			false,
		);
	});

	it("an HTTP error over older data counts by the error", () => {
		expect(
			mergeFailedEarly({ ...httpError(10), data: {}, dataUpdatedAt: 5 }, 20),
		).toBe(true);
	});
});

describe("useMergeReask (CAR-594)", () => {
	type Props = {
		session: { isSuccess: boolean; dataUpdatedAt: number };
		merge: MergeReadState;
	};
	const run = (initial: Props) => {
		const refetch = vi.fn(async () => ({}) as never);
		const hook = renderHook(
			(p: Props) => useMergeReask(p.session, { ...p.merge, refetch }),
			{ initialProps: initial },
		);
		return { refetch, rerender: hook.rerender };
	};

	for (const [name, failed] of [
		["an HTTP error", httpError],
		["an answer carrying error", answeredError],
	] as const) {
		it(`${name} before the session: asked once when it answers`, () => {
			const pending = { isSuccess: false, dataUpdatedAt: 0 };
			const { refetch, rerender } = run({
				session: pending,
				merge: failed(10),
			});
			expect(refetch).not.toHaveBeenCalled();
			const answered = { isSuccess: true, dataUpdatedAt: 20 };
			rerender({ session: answered, merge: failed(10) });
			expect(refetch).toHaveBeenCalledTimes(1);
			// Its answer fails again: not asked again.
			rerender({ session: answered, merge: failed(30) });
			// A later session write (the head check's) asks nothing either.
			rerender({
				session: { isSuccess: true, dataUpdatedAt: 40 },
				merge: failed(30),
			});
			expect(refetch).toHaveBeenCalledTimes(1);
		});

		it(`${name} after the session's first answer: never asked again by a later session write`, () => {
			const { refetch, rerender } = run({
				session: { isSuccess: true, dataUpdatedAt: 20 },
				merge: failed(30),
			});
			rerender({
				session: { isSuccess: true, dataUpdatedAt: 40 },
				merge: failed(30),
			});
			rerender({
				session: { isSuccess: true, dataUpdatedAt: 50 },
				merge: failed(30),
			});
			expect(refetch).not.toHaveBeenCalled();
		});
	}
});
