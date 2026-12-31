// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Suggestion } from "./Suggestion";

afterEach(cleanup);

const AT = {
	target: { kind: "dimension", id: "fixability" },
	field: "score",
} as const;
const accept = () => screen.getByRole("button", { name: /^Accept/ });
const dismiss = () => screen.getByRole("button", { name: /^Dismiss/ });

describe("Suggestion", () => {
	it("shows the agent's value and why, as text, with Accept and Dismiss", async () => {
		const decide = vi.fn(async () => {});
		render(
			<Suggestion
				what="Fixability"
				{...AT}
				why="<b>A migration</b>"
				decide={decide}
			>
				3
			</Suggestion>,
		);
		const row = screen.getByRole("group", {
			name: "Your agent suggests, for Fixability",
		});
		expect(row).toHaveTextContent("3");
		expect(row).toHaveTextContent("<b>A migration</b>");
		await userEvent.click(accept());
		expect(decide).toHaveBeenCalledWith("accepted");
		await userEvent.click(dismiss());
		expect(decide).toHaveBeenLastCalledWith("dismissed");
	});

	it("while a decision is out: its spinner, and no second one; a refusal says why and can be tried again", async () => {
		let fail: (e: Error) => void = () => {};
		const decide = vi.fn(
			() =>
				new Promise<void>((_, reject) => {
					fail = reject;
				}),
		);
		render(
			<Suggestion what="Fixability" {...AT} why="Why" decide={decide}>
				3
			</Suggestion>,
		);
		await userEvent.click(accept());
		expect(
			screen.getByRole("status", { name: "Saving your answer" }),
		).toBeInTheDocument();
		await userEvent.click(dismiss());
		expect(decide).toHaveBeenCalledTimes(1);
		fail(new Error("Not saved: a newer analysis is in"));
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"a newer analysis is in",
		);
		await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
		await userEvent.click(dismiss());
		expect(decide).toHaveBeenCalledTimes(2);
	});

	it("where nothing can be written: no buttons", () => {
		render(
			<Suggestion what="Fixability" {...AT} why="Why">
				3
			</Suggestion>,
		);
		expect(screen.queryByRole("button")).toBeNull();
	});
});
