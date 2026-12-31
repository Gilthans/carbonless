// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { byAgent, byHand } from "../../../test/triage";
import type { Shown, TriageView } from "../../shared/triage";
import { newQueryClient } from "../queryClient";
import { Editable } from "./Editable";
import { fieldEditsFor } from "./fieldEdits";
import { TriageUndoToast } from "./UndoToast";
import type { Change, EditTriage } from "./useTriage";

const SUMMARY = { kind: "summary" } as const;

/** An editable summary whose saves the test answers one by one. */
function setup(first: Shown<string>, line = false) {
	const sent: {
		change: Change;
		land: (shown: Shown<string>) => void;
		fail: (why: string) => void;
	}[] = [];
	const edit: EditTriage = (change) =>
		new Promise<TriageView>((resolve, reject) => {
			sent.push({
				change,
				land: (shown) => {
					ui.rerender(at(shown));
					resolve({} as TriageView);
				},
				fail: (why) => reject(new Error(why)),
			});
		});
	const client = newQueryClient();
	const at = (shown: Shown<string>, writable = true) => (
		<QueryClientProvider client={client}>
			<Editable
				shown={shown}
				target={line ? { kind: "dimension", id: "a" } : SUMMARY}
				field={line ? "headline" : "text"}
				name="the summary"
				line={line}
				edit={writable ? edit : undefined}
			>
				{(text) => <p data-testid="text">{text}</p>}
			</Editable>
			<button type="button">Elsewhere</button>
			<TriageUndoToast triage={{ edit, decide: vi.fn() }} />
		</QueryClientProvider>
	);
	const ui = render(at(first));
	return {
		sent,
		unsaved: fieldEditsFor(client).unsaved,
		readOnly: () => ui.rerender(at(first, false)),
	};
}

const undo = () => screen.findByRole("button", { name: "Undo: the summary" });
const pencil = () => screen.getByRole("button", { name: "Edit the summary" });
const box = () => screen.queryByRole("textbox", { name: "Edit the summary" });
const openBox = async () => {
	await userEvent.click(pencil());
	return box() as HTMLTextAreaElement;
};
const retype = async (text: string) => {
	const el = await openBox();
	await userEvent.clear(el);
	await userEvent.type(el, text);
	return el;
};

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("Editable", () => {
	it("the pencil opens the text in a box, focused; a blur saves it, shown at once as the reviewer's", async () => {
		const { sent } = setup(byAgent("Old"));
		expect(screen.queryByRole("img", { name: "Edited by you" })).toBeNull();
		const el = await openBox();
		expect(el).toHaveValue("Old");
		expect(el).toHaveFocus();
		await userEvent.type(el, " and new");
		await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
		expect(sent.map((s) => s.change)).toEqual([
			{ target: SUMMARY, field: "text", value: "Old and new" },
		]);
		await waitFor(() => expect(box()).toBeNull());
		expect(screen.getByTestId("text")).toHaveTextContent("Old and new");
		expect(screen.getByRole("img", { name: "Edited by you" })).toBeVisible();
		expect(
			screen.getByRole("button", { name: "Edit the summary" }),
		).toHaveAttribute("aria-busy", "true");
		sent[0]?.land(byHand("Old and new", "Old"));
		await waitFor(() => expect(pencil()).not.toHaveAttribute("aria-busy"));
		expect(screen.getByTestId("text")).toHaveTextContent("Old and new");
		await userEvent.click(await undo());
		expect(sent[1]?.change).toEqual({
			target: SUMMARY,
			field: "text",
			cleared: true,
		});
	});

	it("an unchanged text sends nothing on blur", async () => {
		const { sent } = setup(byAgent("Old"));
		const el = await openBox();
		await userEvent.type(el, "x{Backspace} ");
		await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
		await waitFor(() => expect(box()).toBeNull());
		expect(sent).toEqual([]);
		expect(screen.queryByRole("img", { name: "Edited by you" })).toBeNull();
	});

	it("the agent's own text typed back gives the field back to the agent; Undo puts the reviewer's in", async () => {
		const { sent } = setup(byHand("Mine", "Theirs"));
		await retype("Theirs");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		expect(sent).toHaveLength(1);
		expect(sent[0]?.change).toEqual({
			target: SUMMARY,
			field: "text",
			cleared: true,
		});
		sent[0]?.land(byAgent("Theirs"));
		await userEvent.click(await undo());
		expect(sent[1]?.change).toEqual({
			target: SUMMARY,
			field: "text",
			value: "Mine",
		});
	});

	it("text typed while a save is out survives the answer, a success and a failure alike", async () => {
		const { sent } = setup(byAgent("Old"));
		await retype("First");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await openBox();
		await userEvent.type(box() as HTMLElement, " and more");
		sent[0]?.land(byHand("First", "Old"));
		await waitFor(() =>
			expect(
				screen.queryByRole("status", { name: "Saving the summary" }),
			).toBeNull(),
		);
		expect(box()).toHaveValue("First and more");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await openBox();
		await userEvent.type(box() as HTMLElement, "!");
		sent[1]?.fail("Not saved: git failed");
		expect(await screen.findByRole("alert")).toHaveTextContent("git failed");
		expect(box()).toHaveValue("First and more!");
		expect(sent.map((s) => s.change)).toEqual([
			{ target: SUMMARY, field: "text", value: "First" },
			{ target: SUMMARY, field: "text", value: "First and more" },
		]);
	});

	it("a failed save opens the box again with the text as typed and the error; nothing resends it until it is committed", async () => {
		const { sent } = setup(byAgent("Old"));
		await retype("Mine");
		await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
		await waitFor(() => expect(box()).toBeNull());
		sent[0]?.fail("Not saved: the head moved");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Not saved: the head moved",
		);
		expect(box()).toHaveValue("Mine");
		expect(sent).toHaveLength(1);
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(sent).toHaveLength(2);
		await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	});

	it("a text past the limit, or none, is refused before it is sent, and stays in the box", async () => {
		const { sent } = setup(byAgent("Old"));
		const el = await openBox();
		await userEvent.clear(el);
		await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Not saved: an empty summary",
		);
		await userEvent.click(el);
		await userEvent.paste("x".repeat(601));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Not saved: a summary of 601 characters: at most 600",
		);
		expect(box()).toHaveValue("x".repeat(601));
		expect(sent).toEqual([]);
	});

	it("Escape asks before it drops a changed text, and drops an unchanged one", async () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
		const { sent } = setup(byAgent("Old"));
		await retype("Mine");
		await userEvent.keyboard("{Escape}");
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(box()).toHaveValue("Mine");
		confirm.mockReturnValue(true);
		await userEvent.keyboard("{Escape}");
		expect(box()).toBeNull();
		expect(pencil()).toHaveFocus();
		expect(screen.getByTestId("text")).toHaveTextContent("Old");
		await openBox();
		await userEvent.keyboard("{Escape}");
		expect(box()).toBeNull();
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(sent).toEqual([]);
		confirm.mockRestore();
	});

	it("Preview shows the text as the page will, and a switch to it saves nothing", async () => {
		const { sent } = setup(byAgent("Old"));
		await retype("New");
		await userEvent.click(screen.getByRole("button", { name: "Preview" }));
		expect(box()).toBeNull();
		expect(screen.getByTestId("comment-preview")).toHaveTextContent("New");
		expect(screen.getByTestId("text")).toBeVisible();
		await userEvent.click(screen.getByRole("button", { name: "Write" }));
		expect(box()).toBeVisible();
		expect(sent).toEqual([]);
	});

	it("a text of one line: Enter saves, and there is no Preview", async () => {
		const { sent } = setup(byAgent("Old"), true);
		await retype("New");
		expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
		await userEvent.keyboard("{Enter}");
		expect(sent[0]?.change).toEqual({
			target: { kind: "dimension", id: "a" },
			field: "headline",
			value: "New",
		});
		await waitFor(() => expect(box()).toBeNull());
	});

	it("a press on the box's own buttons where they take no focus (Safari): Cancel saves nothing, Preview opens", async () => {
		vi.spyOn(window, "confirm").mockReturnValue(true);
		const { sent } = setup(byAgent("Old"));
		/** The press as Safari makes it: the box blurs, and nothing gets the focus. */
		const press = (name: string) => {
			const button = screen.getByRole("button", { name });
			fireEvent.pointerDown(button);
			act(() => (document.activeElement as HTMLElement).blur());
			fireEvent.pointerUp(button);
			fireEvent.click(button);
		};
		await retype("New");
		press("Preview");
		expect(screen.getByTestId("comment-preview")).toHaveTextContent("New");
		press("Write");
		press("Cancel");
		await waitFor(() => expect(box()).toBeNull());
		expect(sent).toEqual([]);
		expect(screen.getByTestId("text")).toHaveTextContent("Old");
	});

	it("Undo puts back what the server last took, not a text it refused", async () => {
		const { sent } = setup(byAgent("Old"));
		await retype("First");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await retype("Second");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		sent[0]?.fail("Not saved: no");
		sent[1]?.land(byHand("Second", "Old"));
		await userEvent.click(await undo());
		expect(sent[2]?.change).toEqual({
			target: SUMMARY,
			field: "text",
			cleared: true,
		});
	});

	it("a space added while the save is out, then a press elsewhere: nothing is left unsaved, and Undo shows", async () => {
		const { sent, unsaved } = setup(byAgent("Old"));
		await retype("Mine");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await userEvent.type(await openBox(), " ");
		await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));
		await waitFor(() => expect(box()).toBeNull());
		expect(sent).toHaveLength(1);
		sent[0]?.land(byHand("Mine", "Old"));
		await userEvent.click(await undo());
		expect(unsaved()).toBe(false);
		sent[1]?.land(byAgent("Old"));
		await waitFor(() =>
			expect(screen.getByTestId("text")).toHaveTextContent("Old"),
		);
		expect(screen.queryByRole("img", { name: "Edited by you" })).toBeNull();
	});

	it("a space typed since the save stays in the open box as the answer lands: more may follow it", async () => {
		const { sent } = setup(byAgent("Old"));
		await retype("Mine");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await userEvent.type(await openBox(), " ");
		sent[0]?.land(byHand("Mine", "Old"));
		await waitFor(() =>
			expect(
				screen.queryByRole("status", { name: "Saving the summary" }),
			).toBeNull(),
		);
		expect(box()).toHaveValue("Mine ");
		await userEvent.type(box() as HTMLElement, "too");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		expect(sent[1]?.change).toMatchObject({ value: "Mine too" });
	});

	it("the same text saved again behind another: its draft waits for its own answer, and a refusal keeps it", async () => {
		const { sent, unsaved } = setup(byAgent("Old"));
		for (const text of ["First", "Second", "First"]) {
			await retype(text);
			await userEvent.keyboard("{Control>}{Enter}{/Control}");
		}
		expect(sent).toHaveLength(3);
		await act(async () => sent[0]?.land(byHand("First", "Old")));
		expect(unsaved()).toBe(true);
		await act(async () => sent[1]?.land(byHand("Second", "Old")));
		expect(screen.getByTestId("text")).toHaveTextContent("First");
		sent[2]?.fail("Not saved: no");
		expect(await screen.findByRole("alert")).toHaveTextContent("Not saved: no");
		expect(box()).toHaveValue("First");
	});

	it("where nothing can be written there is no pencil", () => {
		const { readOnly } = setup(byAgent("Old"));
		readOnly();
		expect(screen.getByTestId("text")).toHaveTextContent("Old");
		expect(screen.queryByRole("button", { name: /Edit/ })).toBeNull();
	});
});
