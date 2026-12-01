// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { QUESTION_HTML, showOrigin } from "./origin";

let root: HTMLElement;
const q = (sel: string) => root.querySelector(sel) as HTMLElement;

beforeEach(() => {
	root = document.createElement("div");
	root.innerHTML = QUESTION_HTML;
});

describe("the origin chip", () => {
	it("reads as one sentence, the origin in its own chip", () => {
		showOrigin(root, "https://crb.example:4747");
		expect(q("[data-testid=question]").textContent).toBe(
			"Connect to crb at https://crb.example:4747?",
		);
		expect(q("[data-testid=origin]").textContent).toBe(
			"https://crb.example:4747",
		);
		expect(q(".scheme").textContent).toBe("https://");
		expect(q(".host").textContent).toBe("crb.example:4747");
	});

	it("marks http apart from https", () => {
		showOrigin(root, "https://crb.example:4747");
		expect(q("[data-testid=origin]").dataset.scheme).toBe("https");
		showOrigin(root, "http://crb.example:4747");
		expect(q("[data-testid=origin]").dataset.scheme).toBe("http");
		expect(q(".scheme").textContent).toBe("http://");
	});

	it("shows the origin as text, never as markup", () => {
		showOrigin(root, "https://a&lt;b&gt;.example");
		expect(q(".host").textContent).toBe("a&lt;b&gt;.example");
		expect(q(".host").children).toHaveLength(0);
	});
});
