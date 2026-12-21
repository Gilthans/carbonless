// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SincePiece } from "../../shared/pieces";
import type { DiffLine, FileHunks } from "../../shared/types";
import type { SincePart } from "../chapters/sinceModel";
import { GoneFile } from "./FileDiff";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const del = (oldNo: number, text: string, key: string): DiffLine => ({
	kind: "del",
	oldNo,
	baseNo: oldNo,
	text,
	clusterKey: key,
});

/** A file a push took back whole: g1 (old 1-2) is chapter A's, g2 (old 7) chapter B's. */
const hunks: FileHunks = {
	newLineCount: 0,
	hunks: [
		{
			oldStart: 1,
			oldCount: 2,
			newStart: 0,
			newCount: 0,
			lines: [del(1, "alpha one", "g1"), del(2, "alpha two", "g1")],
		},
		{
			oldStart: 7,
			oldCount: 1,
			newStart: 0,
			newCount: 0,
			lines: [del(7, "beta", "g2")],
		},
	],
	pieces: [
		{ hunk: 0, line: 0, key: "g1", owns: null, old: [[1, 3]], new: [] },
		{ hunk: 1, line: 0, key: "g2", owns: null, old: [[7, 8]], new: [] },
	],
};
const pieces: SincePiece[] = hunks.pieces ?? [];
const unit = { index: 3, path: "src/undone.ts", kind: "gone" as const };
const partA: SincePart = {
	chapter: "A",
	index: 3,
	path: "src/undone.ts",
	pieces: [],
	whole: [0],
	rests: [],
	units: [{ ...unit, lines: 2, state: "unreviewed", open: 2 }],
};
const partB: SincePart = {
	chapter: "B",
	index: 3,
	path: "src/undone.ts",
	pieces: [],
	whole: [1],
	rests: [],
	units: [{ ...unit, lines: 1, state: "unreviewed", open: 1 }],
};

describe("GoneFile on a chapter's since page (CAR-538): the part alone", () => {
	it("draws and marks only its part's pieces; the other chapter's fold behind a row naming it", async () => {
		const posts: { changes: unknown[] }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input), "http://test");
				if (init?.method === "POST") {
					posts.push(JSON.parse(String(init.body)));
					return new Response(JSON.stringify({}), { status: 400 });
				}
				const body = url.pathname === "/api/files/3/hunks" ? hunks : {};
				return new Response(JSON.stringify(body), { status: 200 });
			}),
		);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={client}>
				<GoneFile
					index={3}
					path="src/undone.ts"
					revision="r2"
					since={1}
					pieces={pieces}
					sincePart={partA}
					sinceParts={[partA, partB]}
					sinceAfter={() => [partA, partB]}
					chapterLabel={(c) => ({
						number: c === "B" ? "2" : "1",
						title: c === "B" ? "<b>Beta</b>" : "Alpha",
					})}
				/>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Expand file" }));
		await screen.findByText("alpha one");
		expect(screen.queryByText("beta")).toBeNull();
		const fold = screen.getByTestId("part-elsewhere");
		expect(within(fold).getByRole("button").textContent).toBe("1 line in 2›");
		expect(within(fold).getByRole("button").getAttribute("aria-label")).toBe(
			"1 line in chapter 2, <b>Beta</b>",
		);
		expect(fold.querySelector("b")).toBeNull();
		await user.click(
			screen.getByRole("button", { name: "Mark remaining reviewed" }),
		);
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		// B's g2 (old 7) stays unmarked: only A's g1 is sent.
		expect(posts[0]?.changes).toEqual([
			{
				key: "since:1:src/undone.ts",
				state: "reviewed",
				sinceMark: {
					since: 1,
					path: "src/undone.ts",
					reviewed: { old: [[1, 3]], new: [] },
					crossed: { old: [], new: [] },
				},
			},
		]);
	});

	it("its header reads done by the part: B's piece open doesn't keep A's card open", () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
		);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const doneA: SincePart = {
			...partA,
			units: [{ ...unit, lines: 2, state: "reviewed", open: 0 }],
		};
		render(
			<QueryClientProvider client={client}>
				<GoneFile
					index={3}
					path="src/undone.ts"
					revision="r2"
					since={1}
					pieces={pieces}
					sinceMarks={[
						{
							since: 1,
							path: "src/undone.ts",
							reviewed: { old: [[1, 3]], new: [] },
							crossed: { old: [], new: [] },
						},
					]}
					sincePart={doneA}
					sinceParts={[doneA, partB]}
					sinceAfter={() => [doneA, partB]}
				/>
			</QueryClientProvider>,
		);
		// The reset is offered: A's card is finished though B's g2 is open.
		expect(
			screen.getByRole("button", { name: "Unmark reviewed" }),
		).toBeEnabled();
	});

	it("a Markdown file cut over two chapters shows its part as code; one whole in its part keeps Rendered", () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
		);
		const md = (parts: SincePart[]) => {
			const client = new QueryClient({
				defaultOptions: { queries: { retry: false } },
			});
			const part = { ...partA, path: "doc/undone.md" };
			const { container } = render(
				<QueryClientProvider client={client}>
					<GoneFile
						index={3}
						path="doc/undone.md"
						revision="r2"
						since={1}
						pieces={pieces}
						info={{
							kinds: new Map(),
							conflict: false,
							markdownBlocks: true,
							counts: {
								reworked: 0,
								new: 0,
								gone: 1,
								carried: 0,
								reverted: 0,
								removed: 0,
								unticked: 0,
							},
							left: { units: 1, lines: 2 },
						}}
						sincePart={part}
						sinceParts={parts.map((p) => ({ ...p, path: "doc/undone.md" }))}
						sinceAfter={() => parts}
					/>
				</QueryClientProvider>,
			);
			const el = container.querySelector("[data-renderer]");
			const renderer = el?.getAttribute("data-renderer");
			cleanup();
			return renderer;
		};
		expect(md([partA, partB])).toBe("text");
		expect(md([{ ...partA, whole: [0, 1] }])).toBe("markdown");
	});
});
