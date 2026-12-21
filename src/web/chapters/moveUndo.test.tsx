// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { MoveUndoToast, offerMoveUndo, UNDO_MS } from "./moveUndo";
import { moveFailure } from "./useChapters";

const UNDO = [
	{ chapter: "x".repeat(26), files: [{ path: "src/deep/a.ts", whole: true }] },
];

let posts: { url: string; body: unknown }[];
let answer: { status: number; body: unknown };

beforeEach(() => {
	posts = [];
	answer = { status: 200, body: { split: null } };
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				posts.push({ url, body: JSON.parse(String(init.body)) });
			}
			return new Response(JSON.stringify(answer.body), {
				status: init?.method === "POST" ? answer.status : 200,
				headers: { "content-type": "application/json" },
			});
		}),
	);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<MoveUndoToast />
		</QueryClientProvider>,
	);
}

const toast = () => screen.queryByTestId("chapter-move-toast");

describe("MoveUndoToast", () => {
	it("offers Undo for the move; Undo posts the moves back on the move's head, and the toast goes", async () => {
		mount();
		act(() => offerMoveUndo(UNDO, "h1"));
		expect(toast()?.textContent).toContain("Moved a.ts");
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		expect(posts).toEqual([
			{ url: "/api/chapters/place", body: { head: "h1", moves: UNDO } },
		]);
		await vi.waitFor(() => expect(toast()).toBeNull());
	});

	it("an Undo the server refuses (the chapter is gone): the toast says the move couldn't be undone, no Undo again", async () => {
		answer = {
			status: 409,
			body: { error: "Refused: chapter is not in the split", code: "refused" },
		};
		mount();
		act(() => offerMoveUndo(UNDO, "h1"));
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await vi.waitFor(() =>
			expect(toast()?.textContent).toContain("Couldn't undo moving a.ts"),
		);
		expect(toast()?.textContent).not.toContain("Refused");
		expect(toast()).toHaveAttribute("data-failed", "true");
		expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
		expect(posts).toHaveLength(1);
	});

	it("goes by itself after UNDO_MS, sending nothing", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		mount();
		act(() => offerMoveUndo(UNDO, "h1"));
		act(() => vi.advanceTimersByTime(UNDO_MS - 1));
		expect(toast()).not.toBeNull();
		act(() => vi.advanceTimersByTime(1));
		expect(toast()).toBeNull();
		expect(posts).toEqual([]);
	});
});

describe("moveFailure", () => {
	it("speaks the page's words per code, never the server's", () => {
		const err = (code: string) =>
			new ApiError(409, "server words for agents", undefined, undefined, {
				code,
			});
		expect(moveFailure(err("behind"))).toEqual({
			text: "A newer patch set is out · reload",
			retry: false,
		});
		expect(moveFailure(err("head"))).toEqual({
			text: "The PR has a new head · reload",
			retry: false,
		});
		expect(moveFailure(err("read-only"))).toEqual({
			text: "This review is read-only now · reload",
			retry: false,
		});
		expect(moveFailure(err("refused"))).toEqual({
			text: "Couldn't move",
			retry: true,
		});
		expect(moveFailure(new Error("x"))).toEqual({
			text: "Couldn't move",
			retry: true,
		});
	});
});
