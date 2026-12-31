// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { byAgent, byHand, shownDimension } from "../../../test/triage";
import type { ShownDimension, TriageView } from "../../shared/triage";
import { newQueryClient } from "../queryClient";
import { Dimensions } from "./Dimensions";
import type { Change, Triage } from "./useTriage";

afterEach(cleanup);

const HEAD = "a".repeat(40);
const FIVE = [
	shownDimension("blast-radius", 4, {
		name: "Blast radius",
		question: "Who gets hurt?",
		headline: byAgent("Every webhook"),
		details: byAgent("Nothing **alerts**."),
		examples: { low: "Docs only", mid: "One feature", high: "Everyone" },
	}),
	shownDimension("verifiability", 1, { name: "Verifiability" }),
	shownDimension("monitoring", 3, { name: "Monitoring" }),
	shownDimension("fixability", 2, {
		name: "Fixability",
		score: byHand(2, 3, "A migration is in"),
	}),
	shownDimension("debt", 5, { name: "Debt" }),
];

function setup(
	dimensions: ShownDimension[] = FIVE,
	triage: Partial<Triage> | null = {},
) {
	const edits: Change[] = [];
	const edit = vi.fn(async (change: Change) => {
		edits.push(change);
		return {} as TriageView;
	});
	const decide = vi.fn(async () => ({}) as TriageView);
	const writes = triage && { edit, decide, ...triage };
	function Page() {
		const [open, setOpen] = useState<string | null>(null);
		return (
			<QueryClientProvider client={client}>
				<Dimensions
					dimensions={dimensions}
					head={HEAD}
					agent="Claude Code"
					triage={writes}
					open={open}
					onOpen={setOpen}
				/>
			</QueryClientProvider>
		);
	}
	const client = newQueryClient();
	render(<Page />);
	return { edits, edit, decide };
}

const tile = (name: string | RegExp) => screen.getByRole("button", { name });
const details = (name: string) =>
	screen.queryByRole("region", { name: `${name}: details` });

describe("Dimensions", () => {
	it("a tile per dimension in the agent's order: the score reads without its colour, 1 and 2 green, 3 yellow, 4 and 5 red", () => {
		setup();
		const tiles = screen.getAllByTestId("dimension-tile");
		expect(tiles.map((t) => t.dataset.tone)).toEqual([
			"bad",
			"ok",
			"warn",
			"ok",
			"bad",
		]);
		expect(
			tiles.map((t) => within(t).getByTestId("score").textContent),
		).toEqual(["4", "1", "3", "2", "5"]);
		expect(tile("Blast radius: 4 of 5. Every webhook")).toHaveAttribute(
			"aria-expanded",
			"false",
		);
	});

	it("a score that moved since the push before says from what: up or down, in the score's own colour; equal or new says nothing", () => {
		setup([
			shownDimension("up", 4, { name: "Up", was: 3 }),
			shownDimension("down", 4, { name: "Down", was: 5 }),
			shownDimension("mine", 2, {
				name: "Mine",
				score: byHand(2, 4),
				was: 3,
			}),
			shownDimension("same", 3, { name: "Same" }),
		]);
		const moves = screen.getAllByTestId("dimension-tile").map((t) => {
			const moved = t.querySelector<HTMLElement>("[data-moved]");
			return (
				moved && [
					moved.dataset.moved,
					within(moved).getByRole("img").getAttribute("aria-label"),
					moved.textContent,
				]
			);
		});
		expect(moves).toEqual([
			["up", "was 3", "3"],
			["down", "was 5", "5"],
			["down", "was 3", "3"],
			null,
		]);
		const ink = (name: string) =>
			screen.getByRole("img", { name }).parentElement?.className;
		// A 4 is red, whichever way it came.
		expect(ink("was 5")).toContain("text-bad");
		for (const tile of screen.getAllByTestId("dimension-tile").slice(0, 3)) {
			const score = within(tile).getByTestId("score");
			const tone = /text-(ok|warn|bad)/.exec(score.className)?.[0] ?? "none";
			expect(tile.querySelector("[data-moved]")).toHaveClass(tone);
			expect(score).toHaveTextContent(/^[1-5]$/);
		}
	});

	it("a tile opens with Enter and closes with it; one is open at a time, and its details are Markdown", async () => {
		setup();
		tile(/^Blast radius: /).focus();
		await userEvent.keyboard("{Enter}");
		const open = details("Blast radius") as HTMLElement;
		expect(within(open).getByText("Who gets hurt?")).toBeVisible();
		expect(within(open).getByText("alerts").tagName).toBe("STRONG");
		await userEvent.click(tile(/^Monitoring: /));
		expect(details("Blast radius")).toBeNull();
		expect(details("Monitoring")).toBeVisible();
		tile(/^Monitoring: /).focus();
		await userEvent.keyboard("{Enter}");
		expect(details("Monitoring")).toBeNull();
	});

	it("the ? opens by focus: the question, the scale, and a line for a 1, a 3 and a 5 in their colours", async () => {
		setup();
		const about = screen.getByRole("button", { name: "About Blast radius" });
		await userEvent.tab();
		await userEvent.tab();
		expect(about).toHaveFocus();
		const tip = document.getElementById(
			about.getAttribute("aria-describedby") ?? "",
		) as HTMLElement;
		expect(tip).toBeVisible();
		expect(tip).toHaveTextContent("Who gets hurt?");
		expect(tip).toHaveTextContent("1 let it loose");
		expect(tip).toHaveTextContent("5 keep it on a leash");
		for (const [example, tone] of [
			["Docs only", "text-ok"],
			["One feature", "text-warn"],
			["Everyone", "text-bad"],
		] as const) {
			const row = within(tip).getByText(example).parentElement as HTMLElement;
			expect(row.querySelector(`.${tone}`)).not.toBeNull();
		}
		await userEvent.keyboard("{Escape}");
		expect(tip).not.toBeVisible();
	});

	it("with no examples the ? shows the scale alone", () => {
		setup();
		const about = screen.getByRole("button", { name: "About Verifiability" });
		const tip = document.getElementById(
			about.getAttribute("aria-describedby") ?? "",
		);
		expect(tip).toHaveTextContent("1 let it loose");
		expect(tip?.querySelector(".text-warn")).toBeNull();
	});

	it("a score set by hand shows the person icon with the agent's; one with a suggestion a dot", () => {
		setup();
		const fix = screen.getAllByTestId("dimension-tile")[3] as HTMLElement;
		expect(
			within(fix).getByRole("img", {
				name: "Set by you. Claude Code said 3",
			}),
		).toBeInTheDocument();
		expect(
			within(fix).getByRole("img", { name: "1 suggestion" }),
		).toBeInTheDocument();
		const debt = screen.getAllByTestId("dimension-tile")[4] as HTMLElement;
		expect(within(debt).queryByRole("img")).toBeNull();
	});

	it("the score is a radio group: a click saves; the arrows only move, Enter saves", async () => {
		const { edits, edit } = setup();
		await userEvent.click(tile(/^Blast radius: /));
		const group = screen.getByRole("radiogroup", {
			name: "Score of Blast radius",
		});
		const radio = (n: number) =>
			within(group).getByRole("radio", { name: `${n}` });
		expect(radio(4)).toBeChecked();
		await userEvent.click(radio(2));
		const target = { kind: "dimension", id: "blast-radius" } as const;
		expect(edits).toEqual([{ target, field: "score", value: 2 }]);
		expect(edit).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(radio(4)).toBeChecked());
		radio(4).focus();
		await userEvent.keyboard("{ArrowRight}");
		expect(radio(5)).toBeChecked();
		expect(edits).toHaveLength(1);
		await userEvent.keyboard("{Enter}");
		expect(edits[1]).toEqual({ target, field: "score", value: 5 });
	});

	it("a score moved by the arrows is saved when the group loses focus; the same score sends nothing", async () => {
		const { edits } = setup();
		await userEvent.click(tile(/^Monitoring: /));
		const group = screen.getByRole("radiogroup");
		within(group).getByRole("radio", { name: "3" }).focus();
		await userEvent.keyboard("{ArrowRight}{ArrowLeft}");
		await userEvent.tab();
		expect(edits).toEqual([]);
		within(group).getByRole("radio", { name: "3" }).focus();
		await userEvent.keyboard("{ArrowLeft}");
		await userEvent.tab();
		expect(edits).toHaveLength(1);
		expect(edits[0]).toMatchObject({ field: "score", value: 2 });
	});

	it("a score refused stays picked with the error, on its tile, opened again if another was", async () => {
		let fail: (e: Error) => void = () => {};
		setup(FIVE, {
			edit: () =>
				new Promise((_, reject) => {
					fail = reject;
				}),
		});
		await userEvent.click(tile(/^Blast radius: /));
		await userEvent.click(screen.getByRole("radio", { name: "1" }));
		expect(
			screen.getByRole("status", { name: "Saving the score" }),
		).toBeInTheDocument();
		await userEvent.click(tile(/^Monitoring: /));
		await act(async () => fail(new Error("Not saved: git failed")));
		await waitFor(() => expect(details("Blast radius")).toBeVisible());
		const open = details("Blast radius") as HTMLElement;
		expect(within(open).getByRole("alert")).toHaveTextContent("git failed");
		expect(within(open).getByRole("radio", { name: "1" })).toBeChecked();
	});

	it("scores picked one after the other, the first of them again: the last pick shows throughout", async () => {
		const land: (() => void)[] = [];
		setup(FIVE, {
			edit: () =>
				new Promise((resolve) => {
					land.push(() => resolve({} as TriageView));
				}),
		});
		await userEvent.click(tile(/^Blast radius: /));
		const radio = (n: number) => screen.getByRole("radio", { name: `${n}` });
		for (const n of [2, 5, 2]) await userEvent.click(radio(n));
		expect(land).toHaveLength(3);
		await act(async () => land[0]?.());
		expect(radio(2)).toBeChecked();
		await act(async () => land[1]?.());
		expect(radio(2)).toBeChecked();
	});

	it("the suggestion shows with its reason in the opened details; Accept and Dismiss decide on its value", async () => {
		const { decide } = setup();
		await userEvent.click(tile(/^Fixability: /));
		const row = screen.getByRole("group", { name: /suggests/ });
		expect(row).toHaveTextContent("A migration is in");
		await userEvent.click(within(row).getByRole("button", { name: /Accept/ }));
		const what = {
			target: { kind: "dimension", id: "fixability" },
			field: "score",
			value: 3,
		};
		expect(decide).toHaveBeenLastCalledWith(
			{ ...what, decision: "accepted" },
			{
				what: "Fixability",
				change: { target: what.target, field: "score", value: 2 },
			},
		);
		await userEvent.click(within(row).getByRole("button", { name: /Dismiss/ }));
		expect(decide).toHaveBeenLastCalledWith(
			{ ...what, decision: "dismissed" },
			undefined,
		);
	});

	it("two dimensions of one name have a radio group each", async () => {
		setup([
			shownDimension("one", 1, { name: "Same" }),
			shownDimension("two", 5, { name: "Same" }),
		]);
		const names = [];
		for (const n of [1, 5]) {
			await userEvent.click(tile(new RegExp(`^Same: ${n}`)));
			const radio = screen.getByRole("radio", { name: `${n}` });
			expect(radio).toBeChecked();
			names.push((radio as HTMLInputElement).name);
		}
		expect(new Set(names).size).toBe(2);
	});

	it("a dimension kept from an older analysis says so, on its tile and in its details", async () => {
		setup([
			shownDimension("kept", 2, { name: "Kept", older: true }),
			shownDimension("new", 2, { name: "New" }),
		]);
		const [kept, fresh] = screen.getAllByTestId("dimension-tile");
		expect(
			within(kept as HTMLElement).getByRole("img", { name: "Older push" }),
		).toBeInTheDocument();
		expect(within(fresh as HTMLElement).queryByRole("img")).toBeNull();
		await userEvent.click(tile(/^Kept: /));
		expect(details("Kept")).toHaveTextContent("Older push");
	});

	it("a headline's backticked words are code, on the tile and in the details; the name and the box have the text", async () => {
		const headline = "Fired with `void`, a stray ` stays";
		setup([shownDimension("x", 5, { name: "X", headline: byAgent(headline) })]);
		const [t] = screen.getAllByTestId("dimension-tile");
		expect(within(t as HTMLElement).getByText("void").tagName).toBe("CODE");
		await userEvent.click(tile(`X: 5 of 5. ${headline}`));
		const open = details("X") as HTMLElement;
		expect(within(open).getByText("void").tagName).toBe("CODE");
		expect(open).toHaveTextContent("Fired with void, a stray ` stays");
		await userEvent.click(
			screen.getByRole("button", { name: "Edit the headline of X" }),
		);
		expect(screen.getByRole("textbox")).toHaveValue(headline);
	});

	it("hostile Markdown in the details renders inert, and the one-line texts as text", async () => {
		setup([
			shownDimension("x", 3, {
				name: "<img src=x onerror=alert(1)>",
				question: "<script>alert(2)</script>",
				headline: byAgent("<b>bold</b>"),
				details: byAgent(
					'<img src=x onerror="alert(3)"> <a href="javascript:alert(4)">go</a> [md](javascript:alert(5)) <script>alert(6)</script><style>*{}</style>',
				),
			}),
		]);
		await userEvent.click(screen.getByRole("button", { name: /3 of 5/ }));
		const section = screen.getByRole("region", { name: "Dimensions" });
		expect(section.querySelector("script, style, iframe")).toBeNull();
		expect(section.querySelector("[onerror], [onclick]")).toBeNull();
		expect(section.querySelector('[href^="javascript"]')).toBeNull();
		expect(section.querySelector("img")).toBeNull();
		expect(within(section).queryByText("bold")).toBeNull();
		expect(section).toHaveTextContent("<b>bold</b>");
		expect(section).toHaveTextContent("<script>alert(2)</script>");
	});

	it("where nothing can be written: no pencils, no score to set", async () => {
		setup(FIVE, null);
		await userEvent.click(tile(/^Fixability: /));
		expect(screen.queryByRole("radiogroup")).toBeNull();
		expect(screen.queryByRole("button", { name: /Edit|Accept/ })).toBeNull();
	});
});
