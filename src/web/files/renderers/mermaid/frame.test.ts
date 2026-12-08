// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { FrameApi } from "./frameApi";

// Mermaid as the frame sees it, faked: its scratch node, and a draw that
// fails half way (a classDef that breaks its style rules) and leaves it.
const fake = vi.hoisted(() => ({
	initialize: vi.fn(),
	render: vi.fn(async (id: string, source: string) => {
		const scratch = document.createElement("div");
		scratch.id = `d${id}`;
		document.body.append(scratch);
		if (source.includes("BREAK")) throw new Error("  insertRule failed  ");
		scratch.remove();
		return { svg: `<svg id="${id}"></svg>` };
	}),
}));
vi.mock("mermaid", () => ({ default: fake }));

let api: FrameApi;
beforeAll(async () => {
	await import("./frame");
	api = (window as unknown as { crbMermaid: FrameApi }).crbMermaid;
});

describe("Mermaid's frame (CAR-436)", () => {
	it("sets Mermaid up once, with the page's config", async () => {
		await api.render("crb-mermaid-1", "graph TD", { securityLevel: "strict" });
		await api.render("crb-mermaid-2", "graph TD", { securityLevel: "loose" });
		expect(fake.initialize).toHaveBeenCalledTimes(1);
		expect(fake.initialize).toHaveBeenCalledWith({ securityLevel: "strict" });
	});

	it("a draw that fails leaves no scratch node, and answers Mermaid's message", async () => {
		const drawn = await api.render("crb-mermaid-3", "BREAK", {});
		expect(drawn).toEqual({ error: "insertRule failed" });
		expect(document.getElementById("dcrb-mermaid-3")).toBeNull();
		expect(document.body.children).toHaveLength(0);
	});

	it("answers the SVG's text", async () => {
		expect(await api.render("crb-mermaid-4", "graph TD", {})).toEqual({
			svg: '<svg id="crb-mermaid-4"></svg>',
		});
	});
});
