import { describe, expect, it } from "vitest";
import type { Path } from "../../shared/triage.js";
import { type CrbEvent, newEvent } from "../review/events.js";
import { foldTriage } from "./fold.js";

const id = (i: number) => `01jf00000000000000000${String(i).padStart(5, "0")}`;
const HEAD1 = "1".repeat(40);
const HEAD2 = "2".repeat(40);

const pathEvent = (i: number, ts: number, path: Path, head = HEAD1): CrbEvent =>
	({
		...newEvent("triage-path", "dan", { head, path }, "human"),
		id: id(i),
		ts,
	}) as CrbEvent;

describe("foldTriage", () => {
	it("no path: lands on the overview", () => {
		expect(foldTriage([])).toEqual({ landing: "overview", path: null });
	});

	it("quick, then prepare: lands on files", () => {
		const v = foldTriage([
			pathEvent(1, 10, "quick"),
			pathEvent(2, 20, "prepare"),
		]);
		expect(v.landing).toBe("files");
		expect(v.path).toEqual({
			path: "prepare",
			head: HEAD1,
			at: new Date(20).toISOString(),
		});
	});

	it("send-back last: lands on the overview", () => {
		const v = foldTriage([
			pathEvent(1, 10, "quick"),
			pathEvent(2, 20, "send-back"),
		]);
		expect(v.landing).toBe("overview");
		expect(v.path?.path).toBe("send-back");
	});

	it("quick on one head, the review now at another: still lands on files", () => {
		// The fold knows no current head: a path's head never changes the landing.
		const v = foldTriage([pathEvent(1, 10, "quick", HEAD1)]);
		expect(v.landing).toBe("files");
		expect(v.path?.head).toBe(HEAD1);
		expect(foldTriage([pathEvent(1, 10, "quick", HEAD2)]).landing).toBe(
			"files",
		);
	});

	it("any read order folds the same", () => {
		// One ts: the id orders them; of two events with one id the first by JSON text is kept.
		const a = pathEvent(1, 10, "quick");
		const b = pathEvent(2, 10, "send-back");
		const dup = pathEvent(2, 10, "prepare");
		const orders = [
			[a, b, dup],
			[dup, b, a],
			[b, dup, a],
			[dup, a, b],
		];
		const views = orders.map((o) => foldTriage(o));
		for (const v of views) expect(v).toEqual(views[0]);
		expect(views[0]?.path?.path).toBe("prepare");
	});

	it("ignores events of other refs' types", () => {
		const chapters = {
			...newEvent(
				"chapters-set",
				"dan",
				{
					patchset: "1".repeat(64),
					overview: "",
					flow: [],
					chapters: [],
					holds: [],
				} as never,
				"human",
			),
			id: id(9),
			ts: 99,
		} as CrbEvent;
		const marks = {
			...newEvent("line-marks", "dan", {
				patchset: "1".repeat(64),
				files: [],
			} as never),
			id: id(8),
			ts: 98,
		} as CrbEvent;
		const base = [pathEvent(1, 10, "quick")];
		expect(foldTriage([...base, chapters, marks])).toEqual(foldTriage(base));
	});
});
