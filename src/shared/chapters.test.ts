import { describe, expect, it } from "vitest";
import { CHAPTER_LIMITS, chaptersProblem, isChapterId } from "./chapters";

/** A lowercase ULID per number. */
const id = (i: number) => `01jf00000000000000000${String(i).padStart(5, "0")}`;
const chapter = (i: number, extra: object = {}) => ({
	id: id(i),
	title: `Chapter ${i}`,
	intro: "",
	...extra,
});

describe("chaptersProblem", () => {
	it("names each limit with what was sent", () => {
		const many = Array.from({ length: 101 }, (_, i) => chapter(i));
		expect(chaptersProblem({ chapters: many })).toBe(
			"101 chapters: at most 100",
		);
		expect(
			chaptersProblem({ chapters: [chapter(1, { title: "t".repeat(121) })] }),
		).toBe("a title of 121 characters: at most 120");
		expect(chaptersProblem({ chapters: [chapter(1, { title: "" })] })).toBe(
			"an empty title: 1 to 120 characters",
		);
		expect(chaptersProblem({ chapters: [chapter(1, { title: "  " })] })).toBe(
			"an empty title: 1 to 120 characters",
		);
		// Only bidi and zero-width characters: nothing shows, so empty.
		expect(
			chaptersProblem({
				chapters: [chapter(1, { title: "\u202e\u200b\u2066 \u200f\u2069" })],
			}),
		).toBe("an empty title: 1 to 120 characters");
		// Fillers, a soft hyphen, a variation selector, a tag: still nothing.
		expect(
			chaptersProblem({
				chapters: [
					chapter(1, { title: "\u3164\u00ad\ufe0f\u115f\u180b\u{e0041}" }),
				],
			}),
		).toBe("an empty title: 1 to 120 characters");
		expect(chaptersProblem({ flow: [{ step: "\u200b\ufeff" }] })).toBe(
			"an empty flow step: 1 to 120 characters",
		);
		expect(
			chaptersProblem({ chapters: [chapter(1, { title: "\u202ea" })] }),
		).toBeNull();
		expect(
			chaptersProblem({ chapters: [chapter(1, { intro: "i".repeat(2001) })] }),
		).toBe("an intro of 2,001 characters: at most 2,000");
		expect(chaptersProblem({ overview: "o".repeat(3001) })).toBe(
			"an overview of 3,001 characters: at most 3,000",
		);
		expect(
			chaptersProblem({
				flow: Array.from({ length: 31 }, (_, i) => ({ step: `s${i}` })),
			}),
		).toBe("31 flow steps: at most 30");
		expect(chaptersProblem({ flow: [{ step: "s".repeat(121) }] })).toBe(
			"a flow step of 121 characters: at most 120",
		);
		expect(chaptersProblem({ flow: [{ step: "" }] })).toBe(
			"an empty flow step: 1 to 120 characters",
		);
		expect(chaptersProblem({ ranges: 20_001 })).toBe(
			"20,001 ranges in one event: at most 20,000",
		);
	});

	it("counts lengths in UTF-16 units", () => {
		// 60 astral characters are 120 units: at the limit; one more is over.
		const astral = "😀".repeat(60);
		expect(chaptersProblem({ chapters: [chapter(1, { title: astral })] })).toBe(
			null,
		);
		expect(
			chaptersProblem({ chapters: [chapter(1, { title: `${astral}x` })] }),
		).toBe("a title of 121 characters: at most 120");
	});

	it("refuses a broken tree", () => {
		expect(
			chaptersProblem({
				chapters: [
					chapter(1),
					chapter(2, { parent: id(1) }),
					chapter(3, { parent: id(2) }),
				],
			}),
		).toMatch(/two levels at most/);
		expect(
			chaptersProblem({ chapters: [chapter(2, { parent: id(9) })] }),
		).toMatch(/not in the list/);
		expect(
			chaptersProblem({ chapters: [chapter(2, { parent: id(2) })] }),
		).toMatch(/not in the list/);
		expect(chaptersProblem({ chapters: [chapter(1), chapter(1)] })).toMatch(
			/twice/,
		);
		expect(
			chaptersProblem({ chapters: [{ ...chapter(1), id: "NOT-AN-ID" }] }),
		).toMatch(/not a lowercase ULID/);
		expect(
			chaptersProblem({
				chapters: [
					chapter(1, { housekeeping: true }),
					chapter(2, { housekeeping: true }),
				],
			}),
		).toBe("2 housekeeping chapters: at most 1");
		expect(
			chaptersProblem({
				chapters: [
					chapter(1),
					chapter(2, { parent: id(1), housekeeping: true }),
				],
			}),
		).toMatch(/must be top level/);
	});

	it("quotes an untrusted id or parent, cut short", () => {
		const evil = `x\n\u202e${"y".repeat(100_000)}`;
		const parent = chaptersProblem({
			chapters: [chapter(1, { parent: evil })],
		});
		expect(parent).toBe(
			`chapter ${id(1)} under "x\\n\\u202e${"y".repeat(37)}", which is not in the list`,
		);
		const bad = chaptersProblem({ chapters: [chapter(1, { id: evil })] });
		expect(bad).toBe(
			`a chapter id that is not a lowercase ULID: "x\\n\\u202e${"y".repeat(37)}"`,
		);
		// DEL and C1 (U+009B: a one-character CSI), zero-width characters, the BOM.
		const hidden = "\u007f\u009b\u200b\u200c\u200d\ufeff";
		expect(chaptersProblem({ chapters: [chapter(1, { id: hidden })] })).toBe(
			'a chapter id that is not a lowercase ULID: "\\u007f\\u009b\\u200b\\u200c\\u200d\\ufeff"',
		);
	});

	it("is null for a tree at every limit exactly", () => {
		const chapters = Array.from({ length: CHAPTER_LIMITS.chapters }, (_, i) =>
			chapter(i, {
				title: "t".repeat(CHAPTER_LIMITS.title),
				intro: "i".repeat(CHAPTER_LIMITS.intro),
				...(i > 0 && i < 50 ? { parent: id(0) } : {}),
				...(i === 99 ? { housekeeping: true } : {}),
			}),
		);
		expect(
			chaptersProblem({
				chapters,
				overview: "o".repeat(CHAPTER_LIMITS.overview),
				flow: Array.from({ length: CHAPTER_LIMITS.flowSteps }, () => ({
					step: "s".repeat(CHAPTER_LIMITS.flowStep),
					chapter: id(3),
				})),
				ranges: CHAPTER_LIMITS.ranges,
			}),
		).toBe(null);
	});
});

describe("isChapterId", () => {
	it("is a string that is a lowercase ULID, nothing more", () => {
		expect(isChapterId(id(1))).toBe(true);
		for (const bad of [
			id(1).toUpperCase(),
			id(1).slice(1),
			`${id(1)}0`,
			`${id(1)}\n`,
			`01jf0000000000000000000ilo`,
			[id(1)],
			1,
			null,
		]) {
			expect(isChapterId(bad), String(bad)).toBe(false);
		}
		expect(
			chaptersProblem({ chapters: [chapter(1, { id: [id(1)] })] }),
		).toMatch(/not a lowercase ULID/);
	});
});
