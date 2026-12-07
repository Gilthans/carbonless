// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrAttention } from "../../shared/attention";
import {
	attention,
	type Call,
	fakeApi,
	holder,
	person,
	renderWithQuery,
	view,
} from "../home/testing";
import { PassTo } from "./PassTo";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const PASS = "POST /api/attention/acme/api/7/pass";

/** bob holds (asked by tomer, the author); the viewer is bob. */
const SET: PrAttention = attention([holder("bob")]);

function show(answer: (call: Call) => unknown, a: PrAttention = SET) {
	const api = fakeApi(view(), { [PASS]: answer });
	const done: PrAttention[] = [];
	const answered: PrAttention[] = [];
	const { client } = renderWithQuery(
		<PassTo
			owner="acme"
			repo="api"
			number={7}
			attention={a}
			people={{ bob: person("bob") }}
			viewer="bob"
			onDone={(x) => done.push(x)}
			onAnswer={(x) => answered.push(x)}
		/>,
	);
	const sends = () =>
		api.calls.filter((c) => `${c.method} ${c.url}` === PASS).map((c) => c.body);
	return { done, answered, sends, client };
}

const send = () => screen.getByRole("button", { name: "Pass" });
const line = () => screen.getByRole("group", { name: "Next" });

describe("PassTo", () => {
	it("Send is disabled with no one on the line", async () => {
		const { sends } = show(() => ({ attention: SET }));
		// bob passing: the line starts without him, the author greyed.
		expect(
			within(line()).getByRole("img", {
				name: "tomer: Hand back with a review",
			}),
		).toBeInTheDocument();
		expect(send()).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(send());
		expect(sends()).toEqual([]);
	});

	it("Send posts the line and closes with the new set", async () => {
		const after = attention([holder("carol", "requested", "bob")]);
		const { done, sends } = show(() => ({ attention: after }));
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			screen.getByRole("combobox", { name: "Someone else" }),
			"carol{Enter}",
		);
		expect(send()).not.toHaveAttribute("aria-disabled");
		await userEvent.click(send());
		await waitFor(() => expect(done).toEqual([after]));
		expect(sends()).toEqual([{ next: ["carol"], removed: [], viewer: "bob" }]);
	});

	it("a refused write keeps it open with GitHub's message", async () => {
		const { done, answered } = show(() => ({
			attention: SET,
			failed: "Reviews may only be requested from collaborators.",
		}));
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			screen.getByRole("combobox", { name: "Someone else" }),
			"stranger{Enter}",
		);
		await userEvent.click(send());
		expect(await screen.findByTestId("pass-failed")).toHaveTextContent(
			"Reviews may only be requested from collaborators.",
		);
		expect(done).toEqual([]);
		expect(answered).toEqual([SET]);
		expect(screen.getByTestId("pass-to")).toBeInTheDocument();
	});

	it("a line refused as writes-off (gh switched account) has Home's view read again (CAR-462)", async () => {
		const { client } = show(
			() =>
				new Response(
					JSON.stringify({
						error: "Writing to GitHub is off when viewing as someone else",
						code: "writes-off",
					}),
					{ status: 403 },
				),
		);
		client.setQueryData(["home", "view"], view());
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			screen.getByRole("combobox", { name: "Someone else" }),
			"carol{Enter}",
		);
		await userEvent.click(send());
		await waitFor(() =>
			expect(client.getQueryState(["home", "view"])?.isInvalidated).toBe(true),
		);
	});

	it("while a send is out, Send spins and takes no second press", async () => {
		let release: (v: unknown) => void = () => {};
		const held = new Promise((r) => {
			release = r;
		});
		const { sends, done } = show(() => held);
		await userEvent.click(
			within(line()).getByRole("button", { name: "Add someone" }),
		);
		await userEvent.type(
			screen.getByRole("combobox", { name: "Someone else" }),
			"carol{Enter}",
		);
		await userEvent.click(send());
		await waitFor(() => expect(send()).toHaveAttribute("aria-busy", "true"));
		await userEvent.click(send());
		expect(sends()).toHaveLength(1);
		release({ attention: SET });
		await waitFor(() => expect(done).toHaveLength(1));
	});
});
