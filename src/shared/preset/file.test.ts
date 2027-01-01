import { describe, expect, it } from "vitest";
import { unhidden } from "../text.js";
import { type PresetFile, parsePresetFile, presetOids } from "./file.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const valid: PresetFile = {
	v: 1,
	patchsets: [
		{
			head: A,
			base: B,
			marks: [
				{ do: "review-remaining", file: "src/a.ts" },
				{ do: "cross-off", file: "src/a.ts", cluster: "x", reason: "gen" },
			],
		},
		{
			head: C,
			base: B,
			marks: [{ do: "tick", since: 1, file: "src/a.ts", lines: ["- y"] }],
		},
	],
};

const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
/** A copy of `valid` with `f` applied to it. */
// biome-ignore lint/suspicious/noExplicitAny: a test breaks the shape on purpose
type Loose = any;
const broken = (f: (p: Loose) => void) => {
	const p: Loose = structuredClone(valid);
	f(p);
	return parsePresetFile(enc(p));
};

describe("parsePresetFile", () => {
	it("reads a valid file", async () => {
		expect(await parsePresetFile(enc(valid))).toEqual({ preset: valid });
	});

	it("refuses over 256 KiB before parsing (fails without the size check: JSON error)", async () => {
		expect(await parsePresetFile(new Uint8Array(257 * 1024))).toEqual({
			error: "too large",
		});
	});

	it("refuses 21 patch sets", async () => {
		const many = Array.from({ length: 21 }, (_, i) => ({
			head: i.toString(16).padStart(40, "0"),
			base: B,
			marks: [],
		}));
		expect(await parsePresetFile(enc({ v: 1, patchsets: many }))).toEqual({
			error: "too many patch sets (21 > 20)",
		});
	});

	it("refuses 501 marks on one patch set", async () => {
		expect(
			await broken((p) => {
				p.patchsets[0].marks = Array.from({ length: 501 }, () => ({
					do: "review-remaining",
				}));
			}),
		).toEqual({ error: "patch set 1: too many marks (501 > 500)" });
	});

	it("refuses an unknown v", async () => {
		expect(await broken((p) => (p.v = 2))).toEqual({ error: "unknown format" });
	});

	it("refuses junk", async () => {
		expect(await parsePresetFile(new TextEncoder().encode("{nope"))).toEqual({
			error: "not JSON",
		});
		expect(await parsePresetFile(new Uint8Array([0xff, 0xfe]))).toEqual({
			error: "not JSON",
		});
	});

	it.each([
		"HEAD",
		"1a2b3c4",
		"a".repeat(39),
		"A".repeat(40),
		"--upload-pack=x",
	])("refuses a non-OID head or base: %s", async (oid) => {
		expect(await broken((p) => (p.patchsets[0].head = oid))).toEqual({
			error: "patch set 1: head is not a commit id",
		});
		expect(await broken((p) => (p.patchsets[1].base = oid))).toEqual({
			error: "patch set 2: base is not a commit id",
		});
	});

	it.each([0, 2, 3, 1.5, -1, "1"])(
		"refuses a since that isn't an earlier patch set: %s on PS2",
		async (since) => {
			expect(
				await broken((p) => (p.patchsets[1].marks[0].since = since)),
			).toEqual({
				error: "patch set 2 mark 1: since must be an earlier patch set",
			});
		},
	);

	it("refuses a since on PS1", async () => {
		expect(await broken((p) => (p.patchsets[0].marks[0].since = 1))).toEqual({
			error: "patch set 1 mark 1: since must be an earlier patch set",
		});
	});

	it("refuses two patch sets of one snapshot (ensurePatchset would merge them)", async () => {
		expect(await broken((p) => (p.patchsets[1].head = A))).toEqual({
			error: "patch set 2 repeats patch set 1",
		});
	});

	it("refuses a cross-off reason over 500 characters", async () => {
		expect(
			await broken((p) => (p.patchsets[0].marks[1].reason = "r".repeat(501))),
		).toEqual({ error: "patch set 1 mark 2: reason over 500 characters" });
	});

	it("refuses a mark #296's markProblems refuses", async () => {
		expect(
			await broken(
				(p) => (p.patchsets[0].marks[0] = { do: "tick", file: "a" }),
			),
		).toEqual({ error: "patch set 1 mark 1: tick needs lines (their text)" });
		expect(
			await broken((p) => (p.patchsets[0].marks[0] = { do: "erase" })),
		).toEqual({
			error: 'patch set 1 mark 1: unknown mark "erase"',
		});
	});

	it("refuses a mark path with a control character", async () => {
		expect(
			await broken((p) => (p.patchsets[0].marks[0].file = "a\u0000b")),
		).toEqual({
			error: "patch set 1 mark 1: file must not have control characters",
		});
	});

	it("refuses an unknown key on a mark: a typo never becomes a full-diff mark", async () => {
		expect(
			await broken(
				(p) =>
					(p.patchsets[1].marks[0] = { ...p.patchsets[1].marks[0], snice: 1 }),
			),
		).toEqual({ error: 'patch set 2 mark 1: unknown key "snice"' });
	});

	it.each<[string, (p: Loose, key: string) => void]>([
		["a mark's", (p, key) => (p.patchsets[0].marks[0][key] = 1)],
		["a patch set's", (p, key) => (p.patchsets[0][key] = 1)],
		["a mark's kind", (p, key) => (p.patchsets[0].marks[0].do = key)],
	])(
		"a hostile key or value (%s) is shown short, its hidden characters escaped",
		async (_, change) => {
			const got = await broken((p) =>
				change(p, `\n\u202e${"x".repeat(50_000)}`),
			);
			const { error } = got as { error: string };
			expect(error).toMatch(/^patch set 1.*\\u000a\\u202ex/);
			// At most 300 characters, none hidden.
			expect(error).toBe(unhidden(error, 300));
		},
	);

	it("lists every commit once", async () => {
		expect(presetOids(valid)).toEqual([A, B, C]);
	});
});
