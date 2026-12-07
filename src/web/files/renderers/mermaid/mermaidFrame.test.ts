// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameApi } from "./frameApi";

/** The frame page as the server answers it. */
const page = () =>
	new Response("<!doctype html><title>diagrams</title>", { status: 200 });

/**
 * The next frame `mermaidFrame` appends "loads" with `api` on its window
 * (none: its script didn't run): set as it is appended, before jsdom's own
 * load event, which then settles it. Resolves to the frame.
 */
function nextFrame(api: FrameApi | undefined): Promise<HTMLIFrameElement> {
	const append = document.body.append.bind(document.body);
	return new Promise((resolve) => {
		const spy = vi
			.spyOn(document.body, "append")
			.mockImplementation((...nodes) => {
				const frame = nodes[0];
				if (frame instanceof HTMLIFrameElement) {
					Object.defineProperty(frame, "contentWindow", {
						value: api ? { crbMermaid: api } : {},
					});
					spy.mockRestore();
					append(...nodes);
					frame.dispatchEvent(new Event("load"));
					resolve(frame);
					return;
				}
				append(...nodes);
			});
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

/** A fresh module: its `opening` starts empty in each test. */
const fresh = async () => {
	vi.resetModules();
	return (await import("./mermaidFrame")).mermaidFrame;
};

describe("mermaidFrame (CAR-436): a failed load is never kept", () => {
	it("a page that can't be read rejects, and the next call reads it again", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("", { status: 502 }))
			.mockResolvedValueOnce(page());
		vi.stubGlobal("fetch", fetchMock);
		const mermaidFrame = await fresh();
		await expect(mermaidFrame()).rejects.toThrow("502");
		const api: FrameApi = { render: vi.fn(), parse: vi.fn() };
		const opened = nextFrame(api);
		await expect(mermaidFrame()).resolves.toBe(api);
		await opened;
		expect(fetchMock).toHaveBeenCalledTimes(2);
		// Once open, it is kept: no third read.
		await expect(mermaidFrame()).resolves.toBe(api);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("a frame whose script didn't run is removed, and the next call opens a new one", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => page()),
		);
		const mermaidFrame = await fresh();
		const failing = nextFrame(undefined);
		await expect(mermaidFrame()).rejects.toThrow("didn't load");
		const broken = await failing;
		expect(broken.getAttribute("srcdoc")).toContain("diagrams");
		expect(broken.isConnected).toBe(false);
		const api: FrameApi = { render: vi.fn(), parse: vi.fn() };
		const opened = nextFrame(api);
		await expect(mermaidFrame()).resolves.toBe(api);
		const frame = await opened;
		expect(frame).not.toBe(broken);
		expect(frame.isConnected).toBe(true);
	});
});
