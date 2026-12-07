// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen } from "../../../../../test/loading";
import type { FileView } from "../../../../shared/types";
import { newQueryClient } from "../../../queryClient";
import { reloadStale } from "../../useSetStates";
import { MdContent } from "../markdown/MdContent";
import { drawInline, drawMermaid } from "./drawMermaid";
import { MermaidParts, mermaidFences } from "./MermaidView";

// Mermaid can't lay out in jsdom: its drawing is the test's.
vi.mock("./drawMermaid", () => ({
	drawMermaid: vi.fn(async (source: string) =>
		source.includes("BROKEN")
			? { error: "Parse error on line 2: <b>bad</b>" }
			: {
					src: `data:image/svg+xml,${encodeURIComponent(source)}`,
					width: 400,
					height: 200,
				},
	),
	drawInline: vi.fn(async (before: string, after: string) =>
		after.includes("sequenceDiagram")
			? {
					fallback:
						"Inline diff only supported for flowcharts and state diagrams (this is sequence)",
				}
			: {
					src: `data:image/svg+xml,${encodeURIComponent(`${before}|${after}`)}`,
					width: 500,
					height: 200,
				},
	),
}));
vi.mock("../../useSetStates", async (original) => {
	const m = await original<typeof import("../../useSetStates")>();
	return { ...m, reloadStale: vi.fn() };
});

const file = (over: Partial<FileView> = {}): FileView => ({
	index: 3,
	path: "docs/flow.mmd",
	status: "modified",
	binary: false,
	submodule: false,
	additions: 1,
	deletions: 1,
	clusters: [],
	done: false,
	reviewed: false,
	crossedOff: false,
	...over,
});

/** The blob route: each side's text by its `side` (null: 404). */
let sides: Record<"old" | "new", string | null | number>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	sides = { old: "graph TD\n A-->B\n", new: "graph TD\n A-->C\n" };
	fetchMock = vi.fn(async (url: string) => {
		const side = new URL(url, "http://x").searchParams.get("side") as
			| "old"
			| "new";
		const body = sides[side];
		if (typeof body === "number") return new Response(null, { status: body });
		return body === null
			? new Response(null, { status: 404 })
			: new Response(body, { status: 200 });
	});
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.mocked(drawMermaid).mockClear();
	vi.mocked(drawInline).mockClear();
	vi.mocked(reloadStale).mockClear();
});

function show(
	f: FileView,
	opts: { from?: number; inline?: boolean; lineThreads?: string[] } = {},
) {
	const onFailed = vi.fn();
	const client = newQueryClient();
	render(
		<QueryClientProvider client={client}>
			<MermaidParts
				file={f}
				revision="r1"
				{...(opts.from === undefined ? {} : { from: opts.from })}
				view={<span data-testid="switch" />}
				onFailed={onFailed}
				inline={opts.inline === true}
				{...(opts.lineThreads ? { lineThreads: opts.lineThreads } : {})}
			/>
		</QueryClientProvider>,
	);
	return { onFailed };
}

/** The message over the two sides when Inline couldn't be drawn. */
const fallbackNote = () => screen.queryByTestId("mermaid-inline-fallback");

const diagrams = () => screen.queryAllByTestId("mermaid-diagram");
const sidesAsked = () =>
	fetchMock.mock.calls.map((c) => {
		const q = new URL(String(c[0]), "http://x").searchParams;
		return `${q.get("side")}${q.has("from") ? `@${q.get("from")}` : ""}`;
	});

describe("MermaidParts (CAR-436)", () => {
	it("a modified file: before and after, each tagged; the switch in the view bar", async () => {
		const { onFailed } = show(file());
		expect(screen.getByTestId("switch").closest("[data-view-bar]")).not.toBe(
			null,
		);
		await waitFor(() =>
			expect(diagrams().map((d) => d.getAttribute("data-state"))).toEqual([
				"ready",
				"ready",
			]),
		);
		expect(
			diagrams().map((d) => d.querySelector("figcaption")?.textContent),
		).toEqual(["before", "after"]);
		expect(screen.getByTestId("mermaid-pair")).toBeInTheDocument();
		expect(vi.mocked(drawMermaid).mock.calls.map((c) => c[0])).toEqual(
			expect.arrayContaining([sides.old, sides.new]),
		);
		expect(onFailed).not.toHaveBeenLastCalledWith(true);
	});

	it("an added file: one diagram, its old side never asked for", async () => {
		show(file({ status: "added" }));
		await waitFor(() => expect(diagrams()).toHaveLength(1));
		await waitFor(() =>
			expect(diagrams()[0]).toHaveAttribute("data-state", "ready"),
		);
		expect(diagrams()[0]?.querySelector("figcaption")?.textContent).toBe(
			"added",
		);
		expect(sidesAsked()).toEqual(["new"]);
	});

	it("a deleted file: one diagram, the old side", async () => {
		show(file({ status: "deleted" }));
		await waitFor(() =>
			expect(diagrams()[0]).toHaveAttribute("data-state", "ready"),
		);
		expect(diagrams()).toHaveLength(1);
		expect(sidesAsked()).toEqual(["old"]);
	});

	it("the same blob on both sides (a rename): drawn once, untagged", async () => {
		show(file({ status: "renamed", sameBlob: true }));
		await waitFor(() =>
			expect(diagrams()[0]).toHaveAttribute("data-state", "ready"),
		);
		expect(diagrams()).toHaveLength(1);
		expect(diagrams()[0]?.querySelector("figcaption")).toBeNull();
		expect(sidesAsked()).toEqual(["new"]);
	});

	it("a side that fails to parse shows Mermaid's message as text, and reports the failure", async () => {
		sides.new = "graph TD\n BROKEN -->\n";
		const { onFailed } = show(file());
		await waitFor(() =>
			expect(screen.getByTestId("mermaid-error")).toBeInTheDocument(),
		);
		// Escaped: the message's markup is text.
		expect(screen.getByTestId("mermaid-error").textContent).toContain(
			"<b>bad</b>",
		);
		expect(screen.getByTestId("mermaid-error").querySelector("b")).toBeNull();
		await waitFor(() => expect(onFailed).toHaveBeenLastCalledWith(true));
		// The other side still draws.
		expect(diagrams()[0]).toHaveAttribute("data-state", "ready");
	});

	it("over the route's cap: says so in place, never blank", async () => {
		sides.new = 413;
		const { onFailed } = show(file());
		await waitFor(() =>
			expect(screen.getByTestId("mermaid-error")).toHaveTextContent(
				"Too large to draw",
			),
		);
		await waitFor(() => expect(onFailed).toHaveBeenLastCalledWith(true));
	});

	it("loading: a spinner in each box while the text is held, never an empty one", async () => {
		let release: () => void = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		const plain = fetchMock.getMockImplementation() as (
			url: string,
		) => Promise<Response>;
		fetchMock.mockImplementation(async (url: string) => {
			await held;
			return plain(url);
		});
		show(file());
		await expectLoadingThen({
			loading: () =>
				screen.queryAllByRole("status", { name: "Drawing diagram" })[0] ?? null,
			empty: [
				() => screen.queryByTestId("mermaid-error"),
				() => document.querySelector("[data-mermaid-svg]"),
			],
			release,
			result: () => document.querySelector("[data-mermaid-svg]"),
		});
		expect(screen.getByTestId("mermaid-view")).not.toHaveAttribute("aria-busy");
	});

	it("the since view: the interdiff's sides (from), the old one asked even for an added file", async () => {
		show(file({ status: "added" }), { from: 1 });
		await waitFor(() =>
			expect(diagrams().map((d) => d.getAttribute("data-state"))).toEqual([
				"ready",
				"ready",
			]),
		);
		expect(sidesAsked().sort()).toEqual(["new@1", "old@1"]);
	});

	it("the since view: a side the earlier patch set didn't have (404) leaves one diagram", async () => {
		sides.old = null;
		show(file(), { from: 2 });
		await waitFor(() =>
			expect(diagrams()[0]).toHaveAttribute("data-state", "ready"),
		);
		expect(diagrams()).toHaveLength(1);
		expect(diagrams()[0]?.querySelector("figcaption")?.textContent).toBe(
			"added",
		);
	});

	it("Mermaid failing to load says so with Retry, and a retry draws it (never cached as failed)", async () => {
		vi.mocked(drawMermaid).mockRejectedValueOnce(new Error("chunk"));
		vi.mocked(drawMermaid).mockRejectedValueOnce(new Error("chunk"));
		const { onFailed } = show(file());
		await waitFor(() =>
			expect(screen.getAllByTestId("mermaid-error")).toHaveLength(2),
		);
		expect(screen.getAllByTestId("mermaid-error")[0]).toHaveTextContent(
			"Couldn't load the diagram renderer",
		);
		await waitFor(() => expect(onFailed).toHaveBeenLastCalledWith(true));
		for (const button of screen.getAllByRole("button", { name: "Retry" }))
			button.click();
		await waitFor(() =>
			expect(diagrams().map((d) => d.getAttribute("data-state"))).toEqual([
				"ready",
				"ready",
			]),
		);
		await waitFor(() => expect(onFailed).toHaveBeenLastCalledWith(false));
	});

	it("a drawing is an image at its own size, shrinking to three quarters before it scrolls", async () => {
		show(file({ status: "added" }));
		const img = await screen.findByRole("img", { name: "Diagram, added" });
		expect(img).toHaveAttribute("width", "400");
		expect(img.style.width).toBe("400px");
		expect(img.style.maxWidth).toBe("max(100%, 300px)");
		expect(img.getAttribute("src")).toMatch(/^data:image\/svg\+xml,/);
	});

	it("Inline: one diagram of both versions, the sides never drawn on their own", async () => {
		show(file(), { inline: true });
		const merged = await screen.findByRole("img", {
			name: "Diagram, its changes marked",
		});
		expect(decodeURIComponent(merged.getAttribute("src") ?? "")).toContain(
			`${sides.old}|${sides.new}`,
		);
		expect(diagrams()).toHaveLength(0);
		expect(drawMermaid).not.toHaveBeenCalled();
		expect(fallbackNote()).toBeNull();
	});

	it("Inline it can't merge: side by side, with why on top", async () => {
		sides.new = "sequenceDiagram\n A->>B: hi\n";
		show(file(), { inline: true });
		await waitFor(() =>
			expect(fallbackNote()).toHaveTextContent(
				"Inline diff only supported for flowcharts and state diagrams (this is sequence)",
			),
		);
		await waitFor(() =>
			expect(diagrams().map((d) => d.getAttribute("data-state"))).toEqual([
				"ready",
				"ready",
			]),
		);
		expect(screen.queryByTestId("mermaid-inline")).toBeNull();
	});

	it("Inline: a spinner while both versions are read and merged, never an empty box", async () => {
		let release: () => void = () => {};
		const held = new Promise<void>((r) => {
			release = r;
		});
		vi.mocked(drawInline).mockImplementationOnce(async () => {
			await held;
			return { src: "data:image/svg+xml,x", width: 10, height: 10 };
		});
		show(file(), { inline: true });
		await expectLoadingThen({
			loading: () => screen.queryByRole("status", { name: "Drawing diagram" }),
			empty: [() => screen.queryByTestId("mermaid-error")],
			release,
			result: () =>
				screen.queryByRole("img", { name: "Diagram, its changes marked" }),
		});
	});

	it("Inline in the since view of a diagram added after the patch set (old side 404): one diagram, the reason to the switch, never a spinner forever", async () => {
		sides.old = null;
		show(file({ status: "added" }), { from: 1, inline: true });
		await waitFor(() =>
			expect(diagrams()[0]).toHaveAttribute("data-state", "ready"),
		);
		expect(diagrams()).toHaveLength(1);
		// One diagram: nothing to say about Inline.
		expect(fallbackNote()).toBeNull();
		expect(drawInline).not.toHaveBeenCalled();
	});

	it("Inline with a side the blob route refuses (413): Too large to draw in its place, why on top", async () => {
		sides.old = 413;
		const { onFailed } = show(file(), { inline: true });
		await waitFor(() =>
			expect(screen.getByTestId("mermaid-error")).toHaveTextContent(
				"Too large to draw",
			),
		);
		expect(fallbackNote()).toHaveTextContent(
			"The old version: Too large to draw",
		);
		await waitFor(() => expect(onFailed).toHaveBeenLastCalledWith(true));
		// The other side still draws.
		await waitFor(() =>
			expect(diagrams()[1]).toHaveAttribute("data-state", "ready"),
		);
		expect(drawInline).not.toHaveBeenCalled();
	});

	it("an added file has nothing to merge: one diagram, even with Inline wanted", async () => {
		show(file({ status: "added" }), { inline: true });
		await waitFor(() =>
			expect(diagrams()[0]).toHaveAttribute("data-state", "ready"),
		);
		expect(drawInline).not.toHaveBeenCalled();
	});

	it("Side by side (the setting): no merge, no message", async () => {
		sides.new = "sequenceDiagram\n A->>B: hi\n";
		show(file());
		await waitFor(() =>
			expect(diagrams().map((d) => d.getAttribute("data-state"))).toEqual([
				"ready",
				"ready",
			]),
		);
		expect(drawInline).not.toHaveBeenCalled();
		expect(fallbackNote()).toBeNull();
	});

	it("threads on the file's lines: a chip counts them; none, no chip", async () => {
		show(file(), { lineThreads: ["t1", "t2"] });
		expect(
			screen.getByRole("button", { name: "2 threads on lines: show in Text" }),
		).toBeInTheDocument();
		cleanup();
		show(file());
		expect(screen.queryByTestId("mermaid-line-threads")).toBeNull();
	});

	it("a stale revision (409) reads the review again", async () => {
		sides.new = 409;
		show(file());
		await waitFor(() => expect(reloadStale).toHaveBeenCalled());
	});
});

describe("mermaid fences in Markdown (CAR-436)", () => {
	it("leaves out a fence whose text carries word marks: both sides' words aren't a diagram", () => {
		expect(
			mermaidFences(
				'<pre><code class="language-mermaid">graph TD\n  A --&gt; <del class="md-del">B</del><ins class="md-ins">C</ins>\n</code></pre>',
			),
		).toEqual([]);
	});

	it("finds each ```mermaid fence's source in a block's HTML", () => {
		expect(
			mermaidFences(
				'<pre><code class="language-mermaid">graph TD\n  A --&gt; B\n</code></pre><pre><code class="language-ts">x</code></pre>',
			),
		).toEqual(["graph TD\n  A --> B\n"]);
		expect(mermaidFences("<p>language-mermaid</p>")).toEqual([]);
	});

	it("draws a fence over the block, its source kept as text under it", async () => {
		const client = newQueryClient();
		render(
			<QueryClientProvider client={client}>
				<MdContent
					html={
						'<pre><code class="language-mermaid">graph TD\n  A--&gt;B\n</code></pre>'
					}
					className="md-content"
					onRedrawn={() => {}}
				/>
			</QueryClientProvider>,
		);
		const box = await screen.findByTestId("md-mermaid");
		await waitFor(() => expect(box).toHaveAttribute("data-state", "ready"));
		// Outside the rendered text, so marks and selections read it as before.
		expect(box.closest(".md-content")).toBeNull();
		expect(document.querySelector(".md-content code")?.textContent).toBe(
			"graph TD\n  A-->B\n",
		);
	});
});
