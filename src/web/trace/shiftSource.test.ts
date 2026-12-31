// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DATA_IDS,
	mainShiftSource,
	safeTestId,
	shiftSource,
} from "./shiftSource";

const rect = (x: number, y: number) => new DOMRectReadOnly(x, y, 10, 10);

function dom(html: string): HTMLElement {
	const root = document.createElement("div");
	root.innerHTML = html;
	document.body.replaceChildren(root);
	return root;
}

describe("shiftSource (CAR-600)", () => {
	it("names the node by its tag and its own or nearest test id, never its text or label", () => {
		const root = dom(
			`<main><section aria-label="Review Artifacts/secret/path.md" data-testid="files-loading"><div><span id="s">secret title</span></div></section><p id="p">loose text</p></main>`,
		);
		const span = root.querySelector("#s");
		expect(shiftSource(span)).toBe("span in files-loading");
		expect(shiftSource(span?.firstChild)).toBe("span in files-loading");
		expect(shiftSource(root.querySelector("section"))).toBe(
			"section[files-loading]",
		);
		expect(shiftSource(root.querySelector("#p"))).toBe("p in main");
		for (const name of [
			shiftSource(span),
			shiftSource(root.querySelector("#p")),
		]) {
			expect(name).not.toMatch(/secret|loose|path/);
		}
		expect(shiftSource(null)).toBe("?");
	});

	it("keeps a data-built test id's prefix alone, and drops one not in the app's shape", () => {
		expect(safeTestId("avatar-octocat")).toBe("avatar-*");
		expect(safeTestId("next-disabled-someone")).toBe("next-disabled-*");
		expect(safeTestId("next-someone")).toBe("next-*");
		expect(safeTestId("files-loading")).toBe("files-loading");
		expect(safeTestId("Has Spaces/and/path")).toBeNull();
		expect(safeTestId(`x${"a".repeat(100)}`)).toHaveLength(40);
		const root = dom(
			`<div data-testid="avatar-octocat"><img id="i"></div><div data-testid="<b>x</b>"><i id="j"></i></div>`,
		);
		expect(shiftSource(root.querySelector("#i"))).toBe("img in avatar-*");
		expect(shiftSource(root.querySelector("#j"))).toBe("i");
	});

	it("names the source that moved farthest", () => {
		const root = dom(`<div data-testid="a"></div><div data-testid="b"></div>`);
		const [a, b] = [...root.querySelectorAll("div")];
		expect(
			mainShiftSource([
				{ node: a, previousRect: rect(0, 0), currentRect: rect(0, 4) },
				{ node: b, previousRect: rect(0, 0), currentRect: rect(0, 90) },
			]),
		).toBe("div[b]");
		expect(mainShiftSource([])).toBeUndefined();
		expect(mainShiftSource(undefined)).toBeUndefined();
	});

	// A test id built from data (a login, a path) must never reach a span
	// whole: each dynamic one in the app is either known safe (built from a
	// fixed set) or in DATA_IDS. A new one fails here until it is sorted.
	// What the scan sees: template literals inline (data-testid={`…`},
	// testId={`…`}, testId: `…`) or in a const of the same file the id is
	// set from. An id built elsewhere (a helper's return, a prop from
	// another file) is not seen: shiftSource's ID_SHAPE is the only guard
	// there, so keep such ids to fixed sets.
	it("every dynamic test id in src/web is known safe or cut to its prefix", () => {
		// Each with its data parts as `*`: built from a fixed set (a tab, a
		// dot's id, a verdict event) or from another test id.
		const SAFE_DYNAMIC_IDS = new Set([
			"settings-*",
			"verdict-card-*",
			"verdict-*",
			"agent-setup-tab-*",
			"agent-*-tab",
			"*-count",
			"ps-conn-*",
			"ps-dot-*",
			"ps-node-*",
			"*-hint",
			// GitHub's artifacts' rows: the prefix is the tree's or the list's own.
			"*-status",
			"*-error",
			"*-skipped",
			// Settings' two Overview prompts: the prefix is the box's own fixed id.
			"*-reset",
			"*-box",
			"*-note",
			"*-undo",
			// What a path of the triage left to say: its kinds (PathToast.tsx).
			"*-toast",
		]);
		const web = join(import.meta.dirname, "..");
		const found: string[] = [];
		const walk = (dir: string) => {
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				const p = join(dir, e.name);
				if (e.isDirectory()) walk(p);
				else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
					const src = readFileSync(p, "utf8");
					const add = (t: string | undefined) =>
						found.push((t ?? "").replace(/\$\{[^}]*\}/g, "*"));
					// Inline: data-testid={`…`}, testId={`…`}, testId: `…`.
					for (const m of src.matchAll(
						/(?:data-testid|testId)(?:=\{|:\s*)`([^`]*)`/g,
					)) {
						add(m[1]);
					}
					// Through a variable of the same file: data-testid={name}
					// (or testId={name}) and `const name = `…``.
					const templates = new Map<string, string>();
					for (const d of src.matchAll(
						/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*`([^`]*)`/g,
					)) {
						templates.set(d[1] ?? "", d[2] ?? "");
					}
					for (const m of src.matchAll(
						/(?:data-testid|testId)=\{([A-Za-z_$][\w$]*)\}/g,
					)) {
						const t = templates.get(m[1] ?? "");
						if (t !== undefined) add(t);
					}
				}
			}
		};
		walk(web);
		expect(found.length).toBeGreaterThan(0);
		const unsorted = found.filter(
			(t) =>
				!SAFE_DYNAMIC_IDS.has(t) &&
				!DATA_IDS.some((p) => t.startsWith(`${p}-`)),
		);
		expect(unsorted).toEqual([]);
	});
});
