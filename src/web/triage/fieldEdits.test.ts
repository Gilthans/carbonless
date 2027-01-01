import { describe, expect, it } from "vitest";
import type { Score, TriageView } from "../../shared/triage";
import { FieldEdits, fieldKey } from "./fieldEdits";

const target = { kind: "dimension", id: "a" } as const;
const key = fieldKey(target, "score");

describe("FieldEdits", () => {
	it("a score refused, then saved, leaves nothing behind: it has no box to be open", async () => {
		const store = new FieldEdits();
		const save = async (value: Score, answer: Promise<TriageView>) => {
			store.set(key, { draft: value });
			store.send(key, {
				target,
				field: "score",
				change: { target, field: "score", value },
				value,
				clean: (v) => v,
				shown: { value: 1, by: "ai" },
				what: "Alpha",
				edit: () => answer,
			});
			await expect.poll(() => store.get(key).out).toBe(false);
		};
		await save(3, Promise.reject(new Error("Not saved: no")));
		expect(store.get(key)).toMatchObject({
			draft: 3,
			error: "Not saved: no",
			open: false,
		});
		await save(3, Promise.resolve({} as TriageView));
		expect(store.get(key)).toEqual(store.get("no such field"));
		expect(store.unsaved()).toBe(false);
	});
});
