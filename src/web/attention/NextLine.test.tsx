// @vitest-environment jsdom
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrAttention } from "../../shared/attention";
import {
	attention,
	fakeApi,
	holder,
	person,
	renderWithQuery,
	view,
} from "../home/testing";
import { NextLine, useNextLine } from "./NextLine";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const SET: PrAttention = {
	...attention([holder("alice"), holder("bob")]),
	author: "ann",
};

/** The line as a card holds it: its value from useNextLine. */
function Harness(props: {
	attention: PrAttention | undefined;
	viewer: string;
	mode: "review" | "pass";
	seen: (v: string[]) => void;
	removed?: (r: string[]) => void;
}) {
	const line = useNextLine(props.attention, props.viewer, props.mode);
	props.seen(line.value);
	props.removed?.(line.removed);
	return (
		<NextLine
			attention={props.attention}
			viewer={props.viewer}
			mode={props.mode}
			value={line.value}
			onChange={line.onChange}
			people={{ bob: person("bob") }}
		/>
	);
}

function show(
	a: PrAttention | undefined,
	viewer = "alice",
	mode: "review" | "pass" = "review",
) {
	fakeApi(view(), {
		"GET /api/home/people": () => ({
			close: [person("carol")],
			others: [],
			pending: false,
		}),
	});
	let value: string[] = [];
	const utils = renderWithQuery(
		<Harness
			attention={a}
			viewer={viewer}
			mode={mode}
			seen={(v) => (value = v)}
		/>,
	);
	return { ...utils, value: () => value };
}

const line = () => screen.getByRole("group", { name: "Next" });

describe("NextLine", () => {
	it("chips remove, Add opens the people picker, locked chips have no remove", async () => {
		const { value } = show(SET);
		// A reviewer's review: the author locked, bob kept, the viewer off.
		expect(value()).toEqual(["ann", "bob"]);
		expect(
			within(line()).queryByRole("button", { name: "Remove ann" }),
		).toBeNull();
		expect(
			within(line()).getByRole("img", {
				name: "ann: Your review hands the PR to them",
			}),
		).toBeInTheDocument();
		expect(within(line()).queryByText("alice")).toBeNull();
		await userEvent.click(
			within(line()).getByRole("button", { name: "Remove bob" }),
		);
		expect(value()).toEqual(["ann"]);
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		const field = screen.getByRole("combobox", { name: "Someone else" });
		expect(field).toHaveFocus();
		await userEvent.type(field, "car");
		await userEvent.click(await screen.findByRole("option", { name: /carol/ }));
		expect(value()).toEqual(["ann", "carol"]);
		expect(screen.queryByRole("combobox", { name: "Someone else" })).toBeNull();
		// Enter on what was typed takes it; someone on the line already isn't twice.
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			screen.getByRole("combobox", { name: "Someone else" }),
			"@Carol{Enter}",
		);
		expect(value()).toEqual(["ann", "carol"]);
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			screen.getByRole("combobox", { name: "Someone else" }),
			"dave{Enter}",
		);
		expect(value()).toEqual(["ann", "carol", "dave"]);
		// Escape leaves the picker, focus back on Add.
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("combobox", { name: "Someone else" })).toBeNull();
		expect(
			within(line()).getByRole("button", { name: "Add someone" }),
		).toHaveFocus();
	});

	it("a reviewer's Pass offers the author greyed, never on the line", () => {
		const { value } = show(SET, "alice", "pass");
		expect(value()).toEqual(["bob"]);
		const author = within(line()).getByRole("img", {
			name: "ann: Hand back with a review",
		});
		expect(author).toHaveTextContent("ann");
		expect(
			within(line()).queryByRole("button", { name: "Remove ann" }),
		).toBeNull();
	});

	it("while attention loads the line shows a spinner, never an empty line", () => {
		show(undefined);
		expect(line()).toHaveAttribute("aria-busy", "true");
		expect(
			within(line()).getByRole("status", { name: "Loading who's next" }),
		).toBeInTheDocument();
		expect(within(line()).queryByRole("button")).toBeNull();
	});

	it("follows a new set until edited; an edit stays, and what it removed is against the set it was built from", async () => {
		let value: string[] = [];
		let removed: string[] = [];
		fakeApi(view());
		const at = (a: PrAttention) => (
			<Harness
				attention={a}
				viewer="alice"
				mode="review"
				seen={(v) => (value = v)}
				removed={(r) => (removed = r)}
			/>
		);
		const { rerender } = renderWithQuery(at(SET));
		expect(value).toEqual(["ann", "bob"]);
		rerender(at({ ...SET, holders: [holder("alice"), holder("carol")] }));
		expect(value).toEqual(["ann", "carol"]);
		await userEvent.click(
			within(line()).getByRole("button", { name: "Remove carol" }),
		);
		rerender(at({ ...SET, holders: [holder("alice"), holder("dave")] }));
		expect(value).toEqual(["ann"]);
		// carol was taken off; dave came after the edit and was never seen.
		expect(removed).toEqual(["carol"]);
	});

	it("typing can't add the author on a reviewer's Pass, nor what can't be a login", async () => {
		const { value } = show(SET, "alice", "pass");
		for (const typed of ["ann", "Ann", "not a login", "<b>x</b>"]) {
			await userEvent.click(
				within(line()).getByRole("button", { name: "Add someone" }),
			);
			await userEvent.type(
				screen.getByRole("combobox", { name: "Someone else" }),
				`${typed}{Enter}`,
			);
			expect(value(), typed).toEqual(["bob"]);
		}
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			screen.getByRole("combobox", { name: "Someone else" }),
			"jdoe_acme{Enter}",
		);
		expect(value()).toEqual(["bob", "jdoe_acme"]);
	});

	it("a login from GitHub is text, never HTML", () => {
		const evil = "<img src=x onerror=alert(1)>";
		show({ ...SET, holders: [holder(evil)] });
		expect(within(line()).getByText(evil)).toBeInTheDocument();
		expect(document.querySelector("img[src=x], [onerror]")).toBeNull();
	});
});
