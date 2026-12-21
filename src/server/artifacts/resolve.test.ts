import { describe, expect, it } from "vitest";
import type { ArtifactRow, ArtifactVersion } from "../../shared/artifacts.js";
import { resolveArtifacts } from "./resolve.js";

let n = 0;
function v(
	over: Partial<ArtifactVersion> & Pick<ArtifactVersion, "commit" | "side">,
): ArtifactVersion {
	n += 1;
	return {
		id: `01k${String(n).padStart(23, "0")}`,
		attacher: "human",
		reviewer: "dan",
		path: "a.png",
		blob: `blob${n}`,
		mediaType: "image/png",
		size: 1,
		at: new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString(),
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

const rowsOf = (...a: Parameters<typeof resolveArtifacts>) =>
	resolveArtifacts(...a).rows;

describe("resolveArtifacts", () => {
	it("exact commit wins", () => {
		const old = v({ commit: "h1", side: "head" });
		const exact = v({ commit: "h3", side: "head" });
		const r = row(rowsOf([old, exact], earlier, current));
		expect(r?.after?.version).toBe(exact);
		expect(r?.after?.outdated).toBeNull();
		expect(r?.after?.versions).toEqual([exact, old]);
	});

	it("falls back to newest earlier head, outdated true", () => {
		const a = v({ commit: "h1", side: "head" });
		const b = v({ commit: "h2", side: "head" });
		const r = row(rowsOf([b, a], earlier, current));
		expect(r?.after?.version).toBe(b);
		expect(r?.after?.outdated).toEqual({ fromCommit: "h2", patchset: 2 });
	});

	it("base side falls back to earlier base", () => {
		const a = v({ commit: "b1", side: "base" });
		const r = row(rowsOf([a], earlier, current));
		expect(r?.before?.version).toBe(a);
		expect(r?.before?.outdated).toEqual({ fromCommit: "b1", patchset: 1 });
		expect(r?.after).toBeNull();
	});

	it("ancestry is ignored: an ancestor commit not seen as head or base is not carried", () => {
		const a = v({ commit: "ancestor", side: "head" });
		const onBase = v({ commit: "h1", side: "base" });
		const rows = rowsOf([a, onBase], earlier, current);
		expect(rows.flatMap((r) => [r.before, r.after]).filter(Boolean)).toEqual(
			[],
		);
	});

	it("path only on a carried side still appears", () => {
		const a = v({ commit: "h1", side: "head", path: "only-old.png" });
		const rows = rowsOf([a], earlier, current);
		expect(rows.map((r) => r.path)).toEqual(["only-old.png"]);
		expect(rows[0]?.after?.outdated?.patchset).toBe(1);
	});

	it("one side only reads as added or removed", () => {
		const added = v({ commit: "h3", side: "head", path: "new.png" });
		const removed = v({ commit: "b3", side: "base", path: "gone.png" });
		const rows = rowsOf([added, removed], earlier, current);
		expect(row(rows, "new.png")?.before).toBeNull();
		expect(row(rows, "new.png")?.after?.version).toBe(added);
		expect(row(rows, "gone.png")?.after).toBeNull();
		expect(row(rows, "gone.png")?.before?.version).toBe(removed);
	});

	it("attaching to the current commit clears outdated", () => {
		const old = v({ commit: "h2", side: "head" });
		const before = row(rowsOf([old], earlier, current));
		expect(before?.after?.outdated).not.toBeNull();
		const fresh = v({ commit: "h3", side: "head" });
		const after = row(rowsOf([old, fresh], earlier, current));
		expect(after?.after?.outdated).toBeNull();
		expect(after?.after?.version).toBe(fresh);
	});

	it("a version on an unseen commit is unplaced and makes no row", () => {
		const lost = v({ commit: "mid", side: "head", path: "mid.png" });
		const older = v({ commit: "unseen", side: "head", path: "mid.png" });
		const res = resolveArtifacts([lost, older], earlier, current);
		expect(res.rows).toEqual([]);
		expect(res.unplaced).toEqual([older, lost]);
	});

	it("unplaced excludes versions that are shown or carried", () => {
		const shown = v({ commit: "h3", side: "head" });
		const carried = v({ commit: "h1", side: "head" });
		const lost = v({ commit: "mid", side: "head" });
		const res = resolveArtifacts([shown, carried, lost], earlier, current);
		expect(res.unplaced).toEqual([lost]);
		expect(res.rows[0]?.after?.versions).toContain(lost);
	});

	it("two attachers on the same commit and path: both listed, newest shown", () => {
		const a = v({ commit: "h3", side: "head", attacher: "human" });
		const b = v({ commit: "h3", side: "head", attacher: "agent-x" });
		const r = row(rowsOf([a, b], earlier, current));
		expect(r?.after?.version).toBe(b);
		expect(r?.after?.versions).toEqual([b, a]);
		expect(new Set(r?.after?.versions.map((x) => x.attacher)).size).toBe(2);
	});

	it("base moved after a rebase: sides carry independently", () => {
		const base = v({ commit: "b2", side: "base" });
		const head = v({ commit: "h3", side: "head" });
		const r1 = row(rowsOf([base, head], earlier, current));
		expect(r1?.before?.outdated).toEqual({ fromCommit: "b2", patchset: 2 });
		expect(r1?.after?.outdated).toBeNull();
		const oldHead = v({ commit: "h1", side: "head" });
		const r2 = row(rowsOf([base, oldHead], earlier, current));
		expect(r2?.before?.outdated?.patchset).toBe(2);
		expect(r2?.after?.outdated?.patchset).toBe(1);
	});

	it("exact commit beats a newer-in-time older-commit version", () => {
		const exact = v({ commit: "h3", side: "head" });
		const newer = v({ commit: "h2", side: "head" });
		const r = row(rowsOf([exact, newer], earlier, current));
		expect(r?.after?.version).toBe(exact);
		expect(r?.after?.outdated).toBeNull();
	});

	it("recurring head: the badge patch set is the first occurrence", () => {
		const a = v({ commit: "h1", side: "head" });
		const snaps = [
			{ base: "b1", head: "h1" },
			{ base: "b1", head: "h2" },
			{ base: "b1", head: "h1" },
		];
		const r = row(rowsOf([a], snaps, current));
		expect(r?.after?.outdated).toEqual({ fromCommit: "h1", patchset: 1 });
	});
});
