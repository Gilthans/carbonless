import { describe, expect, it } from "vitest";
import { type ArtifactRow, resolveArtifacts } from "./resolve.js";
import type { ArtifactVersion } from "./store.js";

let n = 0;
function v(
	over: Partial<ArtifactVersion> & Pick<ArtifactVersion, "commit" | "side">,
): ArtifactVersion {
	n += 1;
	return {
		id: `01k${String(n).padStart(23, "0")}`,
		attacher: "human",
		path: "a.png",
		blob: `blob${n}`,
		mediaType: "image/png",
		size: 1,
		at: `2026-12-0${Math.min(n, 9)}T00:00:00Z`,
		shared: false,
		...over,
	};
}

const earlier = [
	{ base: "b1", head: "h1" },
	{ base: "b2", head: "h2" },
];
const current = { base: "b3", head: "h3" };
const row = (rows: ArtifactRow[], path = "a.png") =>
	rows.find((r) => r.path === path);

describe("resolveArtifacts", () => {
	it("exact commit wins", () => {
		const old = v({ commit: "h1", side: "head" });
		const exact = v({ commit: "h3", side: "head" });
		const r = row(resolveArtifacts([old, exact], earlier, current));
		expect(r?.after?.version).toBe(exact);
		expect(r?.after?.outdated).toBeNull();
		expect(r?.after?.versions).toEqual([exact, old]);
	});

	it("falls back to newest earlier head, outdated true", () => {
		const a = v({ commit: "h1", side: "head" });
		const b = v({ commit: "h2", side: "head" });
		const r = row(resolveArtifacts([b, a], earlier, current));
		expect(r?.after?.version).toBe(b);
		expect(r?.after?.outdated).toEqual({ fromCommit: "h2", patchset: 2 });
	});

	it("base side falls back to earlier base", () => {
		const a = v({ commit: "b1", side: "base" });
		const r = row(resolveArtifacts([a], earlier, current));
		expect(r?.before?.version).toBe(a);
		expect(r?.before?.outdated).toEqual({ fromCommit: "b1", patchset: 1 });
		expect(r?.after).toBeNull();
	});

	it("ancestry is ignored: an ancestor commit not seen as head or base is not carried", () => {
		const a = v({ commit: "ancestor", side: "head" });
		const onBase = v({ commit: "h1", side: "base" });
		const rows = resolveArtifacts([a, onBase], earlier, current);
		expect(rows.flatMap((r) => [r.before, r.after]).filter(Boolean)).toEqual(
			[],
		);
	});

	it("path only on a carried side still appears", () => {
		const a = v({ commit: "h1", side: "head", path: "only-old.png" });
		const rows = resolveArtifacts([a], earlier, current);
		expect(rows.map((r) => r.path)).toEqual(["only-old.png"]);
		expect(rows[0]?.after?.outdated?.patchset).toBe(1);
	});

	it("one side only reads as added or removed", () => {
		const added = v({ commit: "h3", side: "head", path: "new.png" });
		const removed = v({ commit: "b3", side: "base", path: "gone.png" });
		const rows = resolveArtifacts([added, removed], earlier, current);
		expect(row(rows, "new.png")?.before).toBeNull();
		expect(row(rows, "new.png")?.after?.version).toBe(added);
		expect(row(rows, "gone.png")?.after).toBeNull();
		expect(row(rows, "gone.png")?.before?.version).toBe(removed);
	});

	it("attaching to the current commit clears outdated", () => {
		const old = v({ commit: "h2", side: "head" });
		const before = row(resolveArtifacts([old], earlier, current));
		expect(before?.after?.outdated).not.toBeNull();
		const fresh = v({ commit: "h3", side: "head" });
		const after = row(resolveArtifacts([old, fresh], earlier, current));
		expect(after?.after?.outdated).toBeNull();
		expect(after?.after?.version).toBe(fresh);
	});
});
