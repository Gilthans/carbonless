// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectLoadingThen, heldJson } from "../../../test/loading";
import type { LatestSkills } from "../../shared/quickQuestions";
import {
	DEFAULT_ANALYSIS_PROMPT,
	DEFAULT_PREP_PROMPT,
	OVERVIEW_PROMPT_MAX,
	type OverviewSettings,
} from "../../shared/triage";
import { newQueryClient } from "../queryClient";
import { CONFIRM_MS, UNDO_MS } from "./confirmUndo";
import { OverviewSection } from "./OverviewSection";

const defaults = (): OverviewSettings => ({
	auto: false,
	analysisPrompt: DEFAULT_ANALYSIS_PROMPT,
	prepPrompt: DEFAULT_PREP_PROMPT,
	own: { analysisPrompt: false, prepPrompt: false },
});

/** A fake crb: the settings in memory, every write logged. */
function serve(
	opts: {
		read?: () => Promise<Response>;
		initial?: OverviewSettings;
		/** A write's own answer instead of the fake's (null: the fake's). */
		refuse?: () => Response | null;
		hold?: Promise<unknown>;
		latest?: LatestSkills;
	} = {},
) {
	let now = opts.initial ?? defaults();
	const writes: unknown[] = [];
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url === "/api/skills/latest") {
				return json({ latest: opts.latest ?? null });
			}
			if (url !== "/api/overview-settings") return json({}, 404);
			if ((init?.method ?? "GET") === "GET") {
				return opts.read ? opts.read() : json(now);
			}
			await opts.hold;
			const refused = opts.refuse?.();
			if (refused) return refused;
			const body = JSON.parse(String(init?.body)) as Record<
				string,
				string | null
			>;
			writes.push(body);
			for (const key of ["analysisPrompt", "prepPrompt"] as const) {
				if (!(key in body)) continue;
				const v = body[key];
				now = {
					...now,
					[key]: v ?? defaults()[key],
					own: { ...now.own, [key]: v !== null },
				};
			}
			return json(now);
		}),
	);
	return { writes };
}

function show() {
	render(
		<QueryClientProvider client={newQueryClient()}>
			<OverviewSection />
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

const analysis = () => screen.getByRole("textbox", { name: "Triage prompt" });
const prep = () => screen.getByRole("textbox", { name: "Preparation prompt" });
const resetOf = (testId: string) =>
	within(screen.getByTestId(testId)).getByRole("button", {
		name: /Reset .* to default/,
	});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("Overview prompts on Global settings (CAR-604)", () => {
	it("loading: a skeleton, never a default or empty box; then the two prompts", async () => {
		const held = heldJson();
		serve({ read: () => held.response });
		show();
		await expectLoadingThen({
			loading: () => screen.queryByTestId("overview-loading"),
			empty: [
				() => screen.queryByRole("textbox"),
				() => screen.queryByText("Reset to default"),
			],
			release: () =>
				held.release({
					...defaults(),
					prepPrompt: "/deep-review-prep",
					own: { analysisPrompt: false, prepPrompt: true },
				}),
			result: () => screen.queryByTestId("overview-analysis"),
		});
		expect(screen.getByTestId("settings-overview")).not.toHaveAttribute(
			"aria-busy",
		);
		expect(analysis()).toHaveValue(DEFAULT_ANALYSIS_PROMPT);
		expect(prep()).toHaveValue("/deep-review-prep");
		// Reset to default is off while the prompt is the default.
		expect(resetOf("overview-analysis")).toBeDisabled();
		expect(resetOf("overview-prep")).toBeEnabled();
	});

	it("a failed read is an error with Retry", async () => {
		let fail = true;
		serve({
			read: async () =>
				new Response(
					JSON.stringify(fail ? { error: "no config" } : defaults()),
					{
						status: fail ? 500 : 200,
					},
				),
		});
		const user = show();
		const error = await screen.findByTestId("overview-read-error");
		expect(error).toHaveTextContent("no config");
		expect(screen.queryByTestId("overview-loading")).toBeNull();
		fail = false;
		await user.click(within(error).getByRole("button", { name: "Retry" }));
		await screen.findByTestId("overview-analysis");
	});

	it("saves a prompt when its box loses focus, trimmed; Enter is a newline", async () => {
		const { writes } = serve();
		const user = show();
		await screen.findByTestId("overview-analysis");
		await user.clear(analysis());
		await user.type(analysis(), "\n/triage-it{Enter}now");
		expect(writes).toEqual([]);
		await user.tab();
		await waitFor(() => expect(writes).toHaveLength(1));
		expect(writes[0]).toEqual({ analysisPrompt: "/triage-it\nnow" });
		// The page shows the saved (trimmed) text, and Reset is on.
		await waitFor(() => expect(resetOf("overview-analysis")).toBeEnabled());
		expect(prep()).toHaveValue(DEFAULT_PREP_PROMPT);
	});

	it("does not save an unchanged prompt", async () => {
		const { writes } = serve();
		const user = show();
		await screen.findByTestId("overview-analysis");
		await user.click(prep());
		await user.type(prep(), " ");
		await user.tab();
		expect(writes).toEqual([]);
	});

	it("a blank box is a reset to the default", async () => {
		const { writes } = serve({
			initial: {
				...defaults(),
				prepPrompt: "Mine",
				own: { analysisPrompt: false, prepPrompt: true },
			},
		});
		const user = show();
		await screen.findByTestId("overview-prep");
		await user.clear(prep());
		await user.tab();
		await waitFor(() => expect(writes).toEqual([{ prepPrompt: null }]));
		await waitFor(() => expect(prep()).toHaveValue(DEFAULT_PREP_PROMPT));
	});

	it("over 8,000 characters is refused in place, nothing sent", async () => {
		const { writes } = serve();
		const user = show();
		await screen.findByTestId("overview-analysis");
		await user.click(analysis());
		fireEvent.change(analysis(), {
			target: { value: "x".repeat(OVERVIEW_PROMPT_MAX + 1) },
		});
		await user.tab();
		expect(
			await screen.findByTestId("overview-analysis-note"),
		).toHaveTextContent(/8000/);
		expect(analysis()).toHaveAttribute("aria-invalid", "true");
		expect(writes).toEqual([]);
		// Typing again clears the note.
		fireEvent.change(analysis(), { target: { value: "ok" } });
		expect(screen.queryByTestId("overview-analysis-note")).toBeNull();
	});

	it("saving shows a spinner in a kept slot, the box busy meanwhile", async () => {
		const held = heldJson();
		serve({ hold: held.response });
		const user = show();
		await screen.findByTestId("overview-analysis");
		await user.type(analysis(), " more");
		await user.tab();
		const box = screen.getByTestId("overview-analysis");
		await waitFor(() => expect(box).toHaveAttribute("aria-busy", "true"));
		expect(
			within(box).getByRole("status", { name: "Saving Triage prompt" }),
		).toBeInTheDocument();
		// The reviewer's text stays while it saves.
		expect(analysis()).toHaveValue(`${DEFAULT_ANALYSIS_PROMPT} more`);
		held.release({});
		await waitFor(() => expect(box).not.toHaveAttribute("aria-busy"));
	});

	it("a failed save keeps the reviewer's text and offers Retry; a config that doesn't read says so", async () => {
		let refuse: Response | null = new Response(
			JSON.stringify({ error: "disk full" }),
			{ status: 500 },
		);
		const { writes } = serve({ refuse: () => refuse });
		const user = show();
		await screen.findByTestId("overview-analysis");
		await user.clear(prep());
		await user.type(prep(), "Mine");
		await user.tab();
		const error = await screen.findByTestId("overview-save-error");
		expect(error).toHaveTextContent("Not saved: disk full");
		expect(prep()).toHaveValue("Mine");
		refuse = new Response(
			JSON.stringify({ error: "config.json is not valid JSON" }),
			{ status: 409 },
		);
		await user.click(within(error).getByRole("button", { name: "Retry" }));
		expect(
			await screen.findByTestId("overview-config-error"),
		).toHaveTextContent("Fix it, then Retry");
		refuse = null;
		await user.click(
			within(screen.getByTestId("overview-config-error")).getByRole("button", {
				name: "Retry",
			}),
		);
		await waitFor(() => expect(writes).toEqual([{ prepPrompt: "Mine" }]));
		await waitFor(() =>
			expect(screen.queryByTestId("overview-config-error")).toBeNull(),
		);
		expect(prep()).toHaveValue("Mine");
	});

	it("typing again while a save is out keeps the newer text (and keeps it when the save fails)", async () => {
		for (const fails of [false, true]) {
			cleanup();
			const held = heldJson();
			const { writes } = serve({
				hold: held.response,
				refuse: () =>
					fails
						? new Response(JSON.stringify({ error: "disk full" }), {
								status: 500,
							})
						: null,
			});
			const user = show();
			await screen.findByTestId("overview-analysis");
			await user.type(analysis(), " one");
			await user.tab();
			const box = screen.getByTestId("overview-analysis");
			await waitFor(() => expect(box).toHaveAttribute("aria-busy", "true"));
			await user.click(analysis());
			await user.type(analysis(), " two");
			held.release({});
			await waitFor(() => expect(box).not.toHaveAttribute("aria-busy"));
			expect(analysis()).toHaveValue(`${DEFAULT_ANALYSIS_PROMPT} one two`);
			if (fails) {
				expect(screen.getByTestId("overview-save-error")).toBeInTheDocument();
			} else {
				// Leaving the box saves the newer text.
				await user.tab();
				await waitFor(() => expect(writes).toHaveLength(2));
				expect(writes[1]).toEqual({
					analysisPrompt: `${DEFAULT_ANALYSIS_PROMPT} one two`,
				});
			}
			vi.unstubAllGlobals();
		}
	});

	it("both prompts changed one after the other, the first still saving: neither is lost", async () => {
		const held = heldJson();
		const { writes } = serve({ hold: held.response });
		const user = show();
		await screen.findByTestId("overview-analysis");
		await user.type(analysis(), " A");
		await user.tab();
		await user.type(prep(), " B");
		await user.tab();
		held.release({});
		await waitFor(() => expect(writes).toHaveLength(2));
		await waitFor(() =>
			expect(screen.getByTestId("overview-prep")).not.toHaveAttribute(
				"aria-busy",
			),
		);
		expect(writes).toEqual([
			{ analysisPrompt: `${DEFAULT_ANALYSIS_PROMPT} A` },
			{ prepPrompt: `${DEFAULT_PREP_PROMPT} B` },
		]);
		expect(analysis()).toHaveValue(`${DEFAULT_ANALYSIS_PROMPT} A`);
		expect(prep()).toHaveValue(`${DEFAULT_PREP_PROMPT} B`);
		expect(resetOf("overview-analysis")).toBeEnabled();
		expect(resetOf("overview-prep")).toBeEnabled();
	});

	it("Reset to default asks first, then shows the default at once and offers Undo", async () => {
		const { writes } = serve({
			initial: {
				...defaults(),
				analysisPrompt: "Mine",
				own: { analysisPrompt: true, prepPrompt: false },
			},
		});
		const user = show();
		await screen.findByTestId("overview-analysis");
		await user.click(resetOf("overview-analysis"));
		// Asked, nothing sent, the text still the reviewer's.
		const confirm = within(screen.getByTestId("overview-analysis")).getByRole(
			"button",
			{ name: "Reset Triage prompt to default?" },
		);
		expect(confirm).toHaveTextContent("Reset?");
		expect(writes).toEqual([]);
		expect(analysis()).toHaveValue("Mine");
		await user.click(confirm);
		expect(analysis()).toHaveValue(DEFAULT_ANALYSIS_PROMPT);
		await waitFor(() => expect(writes).toEqual([{ analysisPrompt: null }]));
		const undo = await within(
			screen.getByTestId("overview-analysis"),
		).findByRole("button", { name: "Undo: Reset Triage prompt" });
		await user.click(undo);
		expect(analysis()).toHaveValue("Mine");
		await waitFor(() =>
			expect(writes).toEqual([
				{ analysisPrompt: null },
				{ analysisPrompt: "Mine" },
			]),
		);
		await waitFor(() => expect(resetOf("overview-analysis")).toBeEnabled());
		expect(analysis()).toHaveValue("Mine");
	});

	it("Reset with an unsaved draft: leaving the box saves it, Reset goes back, Undo brings the draft back", async () => {
		const { writes } = serve();
		const user = show();
		await screen.findByTestId("overview-prep");
		await user.type(prep(), " draft");
		// Pressing Reset leaves the box: the draft saves first.
		await user.click(resetOf("overview-prep"));
		await waitFor(() =>
			expect(writes).toEqual([{ prepPrompt: `${DEFAULT_PREP_PROMPT} draft` }]),
		);
		await user.click(
			await within(screen.getByTestId("overview-prep")).findByRole("button", {
				name: "Reset Preparation prompt to default?",
			}),
		);
		expect(prep()).toHaveValue(DEFAULT_PREP_PROMPT);
		await waitFor(() => expect(writes).toHaveLength(2));
		expect(writes[1]).toEqual({ prepPrompt: null });
		await user.click(
			await screen.findByRole("button", {
				name: "Undo: Reset Preparation prompt",
			}),
		);
		expect(prep()).toHaveValue(`${DEFAULT_PREP_PROMPT} draft`);
		await waitFor(() => expect(writes).toHaveLength(3));
		expect(writes[2]).toEqual({ prepPrompt: `${DEFAULT_PREP_PROMPT} draft` });
	});

	it("a failed Reset puts the reviewer's text back, with Retry", async () => {
		let refuse: Response | null = new Response(
			JSON.stringify({ error: "disk full" }),
			{ status: 500 },
		);
		serve({
			initial: {
				...defaults(),
				prepPrompt: "Mine",
				own: { analysisPrompt: false, prepPrompt: true },
			},
			refuse: () => refuse,
		});
		const user = show();
		await screen.findByTestId("overview-prep");
		await user.click(resetOf("overview-prep"));
		await user.click(
			await screen.findByRole("button", {
				name: "Reset Preparation prompt to default?",
			}),
		);
		await screen.findByTestId("overview-save-error");
		expect(prep()).toHaveValue("Mine");
		refuse = null;
		await user.click(
			within(screen.getByTestId("overview-save-error")).getByRole("button", {
				name: "Retry",
			}),
		);
		await waitFor(() => expect(prep()).toHaveValue(DEFAULT_PREP_PROMPT));
	});

	it("the Reset? question ends after a few seconds, on Escape and on a press elsewhere; Undo ends after a few seconds", async () => {
		const { writes } = serve({
			initial: {
				...defaults(),
				prepPrompt: "Mine",
				own: { analysisPrompt: false, prepPrompt: true },
			},
		});
		show();
		await screen.findByTestId("overview-prep");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const asking = () =>
			screen.queryByRole("button", {
				name: "Reset Preparation prompt to default?",
			});
		const press = () =>
			fireEvent.click(
				screen.getByRole("button", {
					name: /^Reset Preparation prompt to default/,
				}),
			);
		press();
		act(() => {
			vi.advanceTimersByTime(CONFIRM_MS - 100);
		});
		expect(asking()).not.toBeNull();
		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(asking()).toBeNull();
		press();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(asking()).toBeNull();
		press();
		fireEvent.pointerDown(prep());
		expect(asking()).toBeNull();
		expect(writes).toEqual([]);
		press();
		fireEvent.click(asking() as HTMLElement);
		for (let i = 0; i < 20 && writes.length === 0; i++) {
			await act(async () => {});
		}
		expect(writes).toEqual([{ prepPrompt: null }]);
		const undo = () => screen.queryByRole("button", { name: /^Undo/ });
		expect(undo()).not.toBeNull();
		act(() => {
			vi.advanceTimersByTime(UNDO_MS - 100);
		});
		expect(undo()).not.toBeNull();
		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(undo()).toBeNull();
	});

	it("/ in a prompt picks one of the agent's skills; the pick is saved on leaving the box", async () => {
		const { writes } = serve({
			latest: {
				agent: "claude",
				at: new Date().toISOString(),
				skills: [
					{ name: "deep-review-prep", description: "Prep" },
					{ name: "other", description: "Other" },
				],
			},
		});
		const user = show();
		await screen.findByTestId("overview-prep");
		await user.clear(prep());
		await user.type(prep(), "/deep");
		const picker = await screen.findByTestId("skill-picker");
		await waitFor(() =>
			expect(within(picker).getAllByRole("option")).toHaveLength(1),
		);
		await user.keyboard("{Enter}");
		expect(prep()).toHaveValue("/deep-review-prep ");
		expect(writes).toEqual([]);
		await user.tab();
		await waitFor(() =>
			expect(writes).toEqual([{ prepPrompt: "/deep-review-prep" }]),
		);
		expect(prep()).toHaveValue("/deep-review-prep");
	});
});
