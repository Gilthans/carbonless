import { afterEach, describe, expect, it } from "vitest";
import { type CodeSpan, commentAvailable } from "../files/selectionActions";
import { closeGlossary, isGlossaryOpen } from "./drawerStore";
import { GLOSSARY_ACTION, glossaryAvailable } from "./glossaryAction";

const line = (more: Partial<CodeSpan> = {}): CodeSpan => ({
	path: "a.ts",
	commit: "c",
	subject: "line",
	startSide: "RIGHT",
	side: "RIGHT",
	startLine: 3,
	line: 3,
	startCol: 2,
	endCol: 9,
	...more,
});

afterEach(closeGlossary);

describe("glossaryAvailable", () => {
	it("is off where the review has no glossary", () => {
		expect(glossaryAvailable(line(), { writes: "as-of", text: "x" })).toBe(
			"Glossary is off as of a cutoff",
		);
		expect(glossaryAvailable(line(), { writes: "viewer", text: "x" })).toBe(
			"Glossary is off when viewing as someone else",
		);
	});

	it("in the Rendered view of a Markdown file, takes the selected text over a block's lines (CAR-356)", () => {
		// A selection's span there: its blocks' lines, no columns.
		const block = line({
			startLine: 2,
			line: 6,
			startCol: null,
			endCol: null,
		});
		const on = { writes: "on", rendered: true } as const;
		expect(glossaryAvailable(block, { ...on, text: "Role" })).toBe(true);
		// The text's own rules stay: a word or a name, on one line.
		expect(glossaryAvailable(block, on)).toBe("Select a word or name");
		expect(glossaryAvailable(block, { ...on, text: "a\nb" })).toBe(
			"Select one line",
		);
		expect(glossaryAvailable(block, { ...on, text: "x".repeat(500) })).toMatch(
			/^Select at most/,
		);
		// Off for the review: that reason first.
		expect(glossaryAvailable(block, { ...on, writes: "viewer" })).toBe(
			"Glossary is off when viewing as someone else",
		);
	});

	it("wants a word or name on one line", () => {
		const on = { writes: "on" } as const;
		expect(
			glossaryAvailable(
				{ path: "a.ts", commit: "c", subject: "file" },
				{ ...on, text: "x" },
			),
		).toBe("Select a word or name");
		expect(
			glossaryAvailable(line({ startLine: 2 }), { ...on, text: "x" }),
		).toBe("Select one line");
		expect(glossaryAvailable(line(), { ...on, text: "a\nb" })).toBe(
			"Select one line",
		);
		expect(glossaryAvailable(line(), on)).toBe("Select a word or name");
		expect(glossaryAvailable(line(), { ...on, text: "   " })).toBe(
			"Select a word or name",
		);
		expect(glossaryAvailable(line(), { ...on, text: " ++ " })).toBe(
			"Select a word or name",
		);
		expect(glossaryAvailable(line(), { ...on, text: "x".repeat(101) })).toBe(
			"Select at most 100 characters",
		);
		expect(glossaryAvailable(line(), { ...on, text: " roleMap " })).toBe(true);
	});

	it("is on for an earlier patch set's read-only view (Comment isn't)", () => {
		expect(
			glossaryAvailable(line(), { writes: "on", text: "Role", readOnly: true }),
		).toBe(true);
		expect(
			glossaryAvailable(line(), { writes: "on", text: " ", readOnly: true }),
		).toBe("Select a word or name");
		// The context is a read-only one: Comment refuses it.
		expect(
			commentAvailable(line(), {
				writes: "on",
				commentLeft: true,
				file: { binary: false, submodule: false },
				readOnly: true,
			}),
		).not.toBe(true);
	});
});

describe("GLOSSARY_ACTION", () => {
	it("opens the panel on Add with the trimmed text, and nothing on a blank one", () => {
		GLOSSARY_ACTION.start(line(), "   ");
		expect(isGlossaryOpen()).toBe(false);
		GLOSSARY_ACTION.start(line(), "  roleMap ");
		expect(isGlossaryOpen()).toBe(true);
	});
});
