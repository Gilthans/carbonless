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
	type AutoBacklog,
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
	agent: true,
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
		/** GET /backlog's answer while the setting is on. */
		offered?: AutoBacklog;
		/** POST /backlog's own answer (default: what is offered goes). */
		press?: () => Promise<Response>;
		latest?: LatestSkills;
	} = {},
) {
	let now = opts.initial ?? defaults();
	const writes: unknown[] = [];
	let offered = opts.offered ?? offer(0);
	/** How many wait, once Home is read. */
	const home = { counted: 0 };
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url === "/api/skills/latest") {
				return json({ latest: opts.latest ?? null });
			}
			if (url === "/api/overview-settings/backlog") {
				if (init?.method === "POST") {
					writes.push("backlog");
					if (opts.press) return opts.press();
					offered = offer(0);
				} else if (offered.counting && home.counted) {
					offered = offer(home.counted);
				}
				return json({ backlog: now.auto ? offered : null });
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
			const { auto } = body as { auto?: unknown };
			if (typeof auto === "boolean") {
				now = { ...now, auto };
				offered = offer(0, { counting: true });
			}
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
	return {
		writes,
		home,
		/** Another tab's, or a hand edit. */
		elsewhere: (change: Partial<OverviewSettings>) => {
			now = { ...now, ...change };
		},
	};
}

const offer = (waiting: number, extra: Partial<AutoBacklog> = {}) => ({
	waiting,
	counting: false,
	error: null,
	...extra,
});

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

	it("a reset and its Undo keep the keyboard's place: on Undo, then on Reset, then on the prompt's name as Undo ends", async () => {
		const { writes } = serve({
			initial: {
				...defaults(),
				prepPrompt: "Mine",
				own: { analysisPrompt: false, prepPrompt: true },
			},
		});
		const user = show();
		await screen.findByTestId("overview-prep");
		const undo = () =>
			screen.getByRole("button", { name: "Undo: Reset Preparation prompt" });
		resetOf("overview-prep").focus();
		await user.keyboard("{Enter}");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(undo()).toHaveFocus());
		await user.keyboard("{Enter}");
		await waitFor(() => expect(resetOf("overview-prep")).toHaveFocus());
		expect(prep()).toHaveValue("Mine");

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		fireEvent.click(resetOf("overview-prep"));
		fireEvent.click(document.activeElement as HTMLElement);
		expect(undo()).toHaveFocus();
		// The save lands well before.
		const saving = () => screen.queryByRole("status", { name: /^Saving/ });
		for (let i = 0; i < 40 && (writes.length < 3 || saving()); i++) {
			await act(async () => {});
		}
		expect(saving()).toBeNull();
		act(() => {
			vi.advanceTimersByTime(UNDO_MS + 1);
		});
		// Reset is off now: nothing to press there.
		expect(
			screen.getByRole("heading", { name: "Preparation prompt" }),
		).toHaveFocus();
	});

	it("a reset pressed elsewhere takes no focus from where the reviewer is", async () => {
		serve({
			initial: {
				...defaults(),
				prepPrompt: "Mine",
				own: { analysisPrompt: false, prepPrompt: true },
			},
		});
		show();
		await screen.findByTestId("overview-prep");
		fireEvent.click(resetOf("overview-prep"));
		analysis().focus();
		fireEvent.click(
			screen.getByRole("button", { name: /^Reset Preparation .*\?$/ }),
		);
		expect(analysis()).toHaveFocus();
	});

	it("typing after a Reset ends the Undo offer, so Undo never throws the new text away", async () => {
		const { writes } = serve({
			initial: {
				...defaults(),
				prepPrompt: "Mine",
				own: { analysisPrompt: false, prepPrompt: true },
			},
		});
		const user = show();
		await screen.findByTestId("overview-prep");
		await user.click(resetOf("overview-prep"));
		await user.click(resetOf("overview-prep"));
		await screen.findByRole("button", { name: /^Undo/ });
		await user.type(prep(), " and more");
		expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
		expect(prep()).toHaveValue(`${DEFAULT_PREP_PROMPT} and more`);
		await user.click(analysis());
		await waitFor(() =>
			expect(writes).toEqual([
				{ prepPrompt: null },
				{ prepPrompt: `${DEFAULT_PREP_PROMPT} and more` },
			]),
		);
	});
});

describe("Analyze new PRs automatically (CAR-604)", () => {
	const toggle = () =>
		screen.findByRole("switch", { name: "Analyze new PRs automatically" });
	const press = () => screen.queryByRole("button", { name: /^Analyze the/ });
	const counting = () =>
		screen.queryByRole("status", { name: "Counting the PRs that wait" });

	it("off by default, saying what it costs; nothing is offered", async () => {
		serve();
		show();
		expect(await toggle()).toHaveAttribute("aria-checked", "false");
		expect(await toggle()).not.toHaveAttribute("aria-disabled");
		const auto = screen.getByTestId("overview-auto");
		expect(auto).toHaveTextContent(/your agent/i);
		expect(auto).toHaveTextContent(/tokens/);
		expect(press()).toBeNull();
		expect(screen.queryByTestId("overview-backlog")).toBeNull();
	});

	it("on: saved, a spinner while what waits is counted, never 0; then the offer, which goes once pressed", async () => {
		const { writes, home } = serve();
		const user = show();
		await user.click(await toggle());
		await waitFor(() => expect(counting()).not.toBeNull());
		expect(await toggle()).toHaveAttribute("aria-checked", "true");
		expect(writes).toEqual([{ auto: true }]);
		const row = screen.getByTestId("overview-backlog");
		expect(row).toHaveAttribute("aria-busy", "true");
		expect(row).not.toHaveTextContent(/None|0/);
		home.counted = 3;
		await waitFor(() => expect(press()).not.toBeNull(), { timeout: 5_000 });
		expect(counting()).toBeNull();
		expect(press()).toHaveTextContent("Analyze the 3 waiting");
		press()?.focus();
		await user.keyboard("{Enter}");
		await waitFor(() => expect(press()).toBeNull());
		expect(writes).toEqual([{ auto: true }, "backlog"]);
		expect(screen.getByTestId("overview-backlog")).toHaveTextContent(
			"None left from before",
		);
		// The button is gone: the keyboard stays in the section.
		expect(await toggle()).toHaveFocus();
	});

	it("the press shows it is on its way, once; a failed one says why and stays", async () => {
		const held = heldJson();
		let answer = () => held.response;
		const { writes } = serve({
			initial: { ...defaults(), auto: true },
			offered: offer(2),
			press: () => answer(),
		});
		const user = show();
		await waitFor(() => expect(press()).not.toBeNull());
		await user.click(press() as HTMLElement);
		expect(
			await screen.findByRole("status", { name: "Queueing" }),
		).toBeInTheDocument();
		await user.click(press() as HTMLElement);
		expect(writes).toEqual(["backlog"]);
		held.release({ backlog: offer(2) });
		await waitFor(() =>
			expect(screen.queryByRole("status", { name: "Queueing" })).toBeNull(),
		);
		answer = async () =>
			new Response(JSON.stringify({ error: "disk full" }), { status: 500 });
		await user.click(press() as HTMLElement);
		expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
		expect(press()).not.toBeNull();
	});

	it("what couldn't be read is an error, not an empty count", async () => {
		serve({
			initial: { ...defaults(), auto: true },
			offered: offer(0, { error: "acme/api: Rate limited by GitHub" }),
		});
		show();
		await toggle();
		const row = screen.getByTestId("overview-backlog");
		await waitFor(() =>
			expect(row).toHaveTextContent("acme/api: Rate limited by GitHub"),
		);
		expect(row).not.toHaveTextContent(/None/);
	});

	it("a count that can't be asked for is an error too, never none", async () => {
		serve({ initial: { ...defaults(), auto: true } });
		const fake = globalThis.fetch;
		vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
			url.endsWith("/backlog")
				? Promise.resolve(
						new Response(JSON.stringify({ error: "git: busy" }), {
							status: 500,
						}),
					)
				: fake(url, init),
		);
		show();
		await toggle();
		const row = screen.getByTestId("overview-backlog");
		expect(row).not.toHaveTextContent(/None/);
		await waitFor(() => expect(row).toHaveTextContent("git: busy"));
		expect(row).not.toHaveTextContent(/None/);
	});

	it("a first count that failed is asked for again by itself", async () => {
		let fail = true;
		serve({ initial: { ...defaults(), auto: true }, offered: offer(2) });
		const fake = globalThis.fetch;
		vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
			fail && url.endsWith("/backlog")
				? Promise.resolve(new Response("{}", { status: 500 }))
				: fake(url, init),
		);
		vi.useFakeTimers({ shouldAdvanceTime: true });
		show();
		await toggle();
		const row = screen.getByTestId("overview-backlog");
		await waitFor(() => expect(row).not.toHaveAttribute("aria-busy"));
		expect(press()).toBeNull();
		fail = false;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(31_000);
		});
		await waitFor(() => expect(press()).not.toBeNull());
	});

	it("turned off elsewhere: nothing is said of what waits, and the switch follows", async () => {
		const { elsewhere } = serve({
			initial: { ...defaults(), auto: true },
			offered: offer(2),
		});
		const user = show();
		await waitFor(() => expect(press()).not.toBeNull());
		elsewhere({ auto: false });
		const said: string[] = [];
		const row = screen.getByTestId("overview-backlog");
		const watch = new MutationObserver(() => said.push(row.textContent ?? ""));
		watch.observe(row, { childList: true, subtree: true, characterData: true });
		await user.click(press() as HTMLElement);
		await waitFor(async () =>
			expect(await toggle()).toHaveAttribute("aria-checked", "false"),
		);
		watch.disconnect();
		expect(said.join()).not.toMatch(/None/);
		expect(screen.queryByTestId("overview-backlog")).toBeNull();
	});

	it("off again: the offer goes", async () => {
		const { writes } = serve({
			initial: { ...defaults(), auto: true },
			offered: offer(2),
		});
		const user = show();
		await user.click(await toggle());
		await waitFor(() =>
			expect(screen.queryByTestId("overview-backlog")).toBeNull(),
		);
		expect(writes).toEqual([{ auto: false }]);
		expect(await toggle()).toHaveAttribute("aria-checked", "false");
	});

	it("without an agent: off, can't be turned on, and says so", async () => {
		const { writes } = serve({ initial: { ...defaults(), agent: false } });
		const user = show();
		expect(await toggle()).toHaveAttribute("aria-disabled", "true");
		expect(await toggle()).toHaveAttribute("aria-checked", "false");
		expect(screen.getByTestId("overview-auto-why")).toHaveTextContent(
			/No agent is configured/,
		);
		await user.click(await toggle());
		expect(writes).toEqual([]);
	});

	it("the agent removed while it is on: paused, saying why, and it can still be turned off", async () => {
		const { writes } = serve({
			initial: { ...defaults(), auto: true, agent: false },
		});
		const user = show();
		expect(await toggle()).toHaveAttribute("aria-checked", "true");
		expect(screen.getByTestId("overview-auto-why")).toHaveTextContent(
			/Paused: no agent is configured/,
		);
		expect(screen.queryByTestId("overview-backlog")).toBeNull();
		await user.click(await toggle());
		await waitFor(() => expect(writes).toEqual([{ auto: false }]));
		await waitFor(async () =>
			expect(await toggle()).toHaveAttribute("aria-disabled", "true"),
		);
	});

	it("a save that is out shows a spinner in the switch's place; one that fails says why and changes nothing", async () => {
		let let_ = () => {};
		const hold = new Promise<void>((r) => {
			let_ = r;
		});
		serve({
			hold,
			refuse: () =>
				new Response(JSON.stringify({ error: "No agent is configured" }), {
					status: 400,
				}),
		});
		const user = show();
		await user.click(await toggle());
		const saving = "Saving Analyze new PRs automatically";
		expect(
			await screen.findByRole("status", { name: saving }),
		).toBeInTheDocument();
		expect(await toggle()).toHaveAttribute("aria-busy", "true");
		let_();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Not saved: No agent is configured",
		);
		expect(await toggle()).toHaveAttribute("aria-checked", "false");
		expect(screen.queryByRole("status", { name: saving })).toBeNull();
	});
});
