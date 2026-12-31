// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type HomeRow,
	slotKey,
	type TriageSlot,
	type TriageSlots,
} from "../../shared/home";
import { HomePage } from "./HomePage";
import { SLOTS_ACTIVE_MS, slotsInterval } from "./homeApi";
import {
	fakeApi,
	held,
	person,
	renderWithQuery,
	row,
	shownTooltip,
	type TestHome,
	view,
} from "./testing";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const SLOTS = "GET /api/home/triage";
const ANALYZE = "POST /api/home/triage/analyze";
const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
const theirs = row({ number: 7, title: "Seven" });
const answerOf = (slot: TriageSlot | undefined, r = theirs): TriageSlots => ({
	slots: slot ? { [slotKey(r)]: slot } : {},
});
const done = (extra: object = {}): TriageSlot =>
	({
		state: "done",
		path: "quick",
		reason: "Deletes dead code",
		score: 2,
		older: false,
		review: REVIEW,
		...extra,
	}) as TriageSlot;

/** Home with one row, its slot as the server says it. */
function setup(
	slot: TriageSlot | undefined | (() => unknown),
	{
		r = theirs,
		analyze,
		over = {},
	}: {
		r?: HomeRow;
		analyze?: (body: unknown) => unknown;
		over?: Partial<TestHome>;
	} = {},
) {
	const api = fakeApi(view({ reviewing: [r] }, over), {
		[SLOTS]: () => (typeof slot === "function" ? slot() : answerOf(slot, r)),
		...(analyze ? { [ANALYZE]: ({ body }) => analyze(body) } : {}),
	});
	return { ...api, ...renderWithQuery(<HomePage />) };
}
const cell = async () => {
	const li = await screen.findByTestId("home-row");
	return li.querySelector<HTMLElement>('[data-col="triage"]') as HTMLElement;
};

describe("a row's triage slot (CAR-604)", () => {
	it("spins until the server says, never offering Analyze before", async () => {
		const gate = held();
		setup(async () => {
			await gate.gate;
			return answerOf({ state: "none" });
		});
		const c = await cell();
		expect(
			within(c).getByRole("status", { name: "Loading triage" }),
		).toBeTruthy();
		expect(c.querySelector('[aria-busy="true"]')).toBeTruthy();
		expect(within(c).queryByRole("button")).toBeNull();
		gate.release();
		expect(
			await within(c).findByRole("button", { name: "Analyze" }),
		).toBeTruthy();
		expect(within(c).queryByRole("status")).toBeNull();
	});

	it("a row the answer doesn't know yet spins, and is asked for again soon", async () => {
		setup(undefined);
		const c = await cell();
		await waitFor(() =>
			expect(
				within(c).getByRole("status", { name: "Loading triage" }),
			).toBeTruthy(),
		);
		const state = (slots: TriageSlots["slots"]) => ({ data: { slots } });
		expect(slotsInterval(2, state({}), ["a/b#1"])).toBe(SLOTS_ACTIVE_MS);
		expect(slotsInterval(2, { data: undefined }, [])).toBe(SLOTS_ACTIVE_MS);
		expect(
			slotsInterval(2, state({ "a/b#1": { state: "none" } }), ["a/b#1"]),
		).toBe(120_000);
		for (const s of ["queued", "waiting", "running"] as const) {
			expect(slotsInterval(2, state({ "a/b#1": { state: s } }), [])).toBe(
				SLOTS_ACTIVE_MS,
			);
		}
	});

	it("a read that failed says so, not that there is nothing", async () => {
		setup(
			() => new Response(JSON.stringify({ error: "broken" }), { status: 500 }),
		);
		const c = await cell();
		expect(
			await within(c).findByRole("img", { name: "Triage not read: broken" }),
		).toBeTruthy();
		expect(within(c).queryByRole("button")).toBeNull();
	});

	it("Analyze asks for this PR alone, spins at once, and shows what the server says; it never opens the row", async () => {
		const gate = held();
		const asked: unknown[] = [];
		setup(
			{ state: "none" },
			{
				analyze: async (body) => {
					asked.push(body);
					await gate.gate;
					return answerOf({ state: "queued" });
				},
			},
		);
		const c = await cell();
		const opened = vi.fn();
		(await screen.findByRole("link", { name: /Seven/ })).addEventListener(
			"click",
			opened,
		);
		await userEvent.click(
			await within(c).findByRole("button", { name: "Analyze" }),
		);
		expect(
			await within(c).findByRole("status", { name: "Asking for the analysis" }),
		).toBeTruthy();
		gate.release();
		expect(await within(c).findByRole("img", { name: "Queued" })).toBeTruthy();
		expect(asked).toEqual([
			{ prs: [{ owner: "acme", repo: "api", number: 7 }] },
		]);
		expect(opened).not.toHaveBeenCalled();
	});

	it("an Analyze refused says why, and can be pressed again", async () => {
		setup(
			{ state: "none" },
			{
				analyze: () =>
					new Response(JSON.stringify({ error: "acme/api#7 is merged" }), {
						status: 400,
					}),
			},
		);
		const c = await cell();
		await userEvent.click(
			await within(c).findByRole("button", { name: "Analyze" }),
		);
		expect((await screen.findByTestId("analyze-failed")).textContent).toContain(
			"Not analyzed: acme/api#7 is merged",
		);
		expect(within(c).getByRole("button", { name: "Analyze" })).toBeTruthy();
	});

	it("a failed run says why, and is a press to analyze again", async () => {
		setup({ state: "failed", error: "exited with code 1" });
		const c = await cell();
		const again = await within(c).findByRole("button", {
			name: "Analysis failed: exited with code 1. Analyze again",
		});
		await userEvent.hover(again);
		expect((await shownTooltip()).textContent).toMatch(/exited with code 1/);
	});

	it("running spins in its own words; waiting leads to the review", async () => {
		const { state, client } = setup({ state: "running" });
		void state;
		const c = await cell();
		expect(
			await within(c).findByRole("status", { name: "Analyzing" }),
		).toBeTruthy();
		client.setQueryData(
			["home", "triage"],
			answerOf({ state: "waiting", review: REVIEW }),
		);
		const link = await within(c).findByRole("link", {
			name: "Waiting for your agent",
		});
		expect(link.getAttribute("href")).toBe(`/r/${REVIEW}/overview`);
	});

	it.each([
		[1, "text-ok"],
		[2, "text-ok"],
		[3, "text-warn"],
		[4, "text-bad"],
		[5, "text-bad"],
	] as const)("done, highest score %i: %s", async (score, ink) => {
		setup(done({ score }));
		const link = await within(await cell()).findByRole("link");
		expect(link.className).toContain(ink);
		expect(link.getAttribute("aria-label")).toBe(
			`Quick Review suggested, highest score ${score}: Deletes dead code`,
		);
		expect(link.getAttribute("href")).toBe(`/r/${REVIEW}/overview`);
		expect(within(link).queryByTestId("triage-older")).toBeNull();
	});

	it("done for an older push: the same, with a dot and the words", async () => {
		setup(done({ older: true }));
		const link = await within(await cell()).findByRole("link", {
			name: /Deletes dead code\. Older push$/,
		});
		expect(within(link).getByTestId("triage-older")).toBeTruthy();
		await userEvent.hover(link);
		expect((await shownTooltip()).textContent).toMatch(/Older push/);
	});

	it("once the reviewer chose, their path, muted, and what the agent suggested", async () => {
		setup(done({ path: "send-back", suggested: "prepare", score: 5 }));
		const link = await within(await cell()).findByRole("link", {
			name: "You chose Send Back. Prepare For Review suggested, highest score 5: Deletes dead code",
		});
		expect(link.className).toContain("text-muted");
		expect(link.className).not.toContain("text-bad");
	});

	it("the agent's words are text, never markup", async () => {
		setup(done({ reason: '<img src=x onerror="alert(1)"> **bold**' }));
		const link = await within(await cell()).findByRole("link");
		await userEvent.hover(link);
		const tip = await shownTooltip();
		expect(tip.textContent).toContain(
			'<img src=x onerror="alert(1)"> **bold**',
		);
		expect(tip.querySelector("img, strong")).toBeNull();
	});

	it("nothing on the viewer's own PR, nor on one that is over with no analysis; its place is kept", async () => {
		for (const r of [
			row({ number: 7, author: person("dan") }),
			row({ number: 7, state: "MERGED", closedAt: "2026-01-01T00:00:00Z" }),
		]) {
			setup(undefined, { r });
			const c = await cell();
			expect(c.querySelector("button, a, [role]")).toBeNull();
			expect(c.children).toHaveLength(1);
			cleanup();
		}
	});

	it("a merged PR's analysis still shows", async () => {
		setup(done(), { r: row({ number: 7, state: "MERGED" }) });
		expect(await within(await cell()).findByRole("link")).toBeTruthy();
	});

	it("Home's own refresh reads the slots again", async () => {
		const api = setup({ state: "none" });
		await within(await cell()).findByRole("button", { name: "Analyze" });
		const reads = () =>
			api.calls.filter((c) => c.url === "/api/home/triage").length;
		const before = reads();
		await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
		await waitFor(() => expect(reads()).toBeGreaterThan(before));
	});
});
