// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	itemId,
	shownAnalysis,
	shownAsk,
	triageView,
} from "../../../test/triage";
import { sourceKey, type TriageView } from "../../shared/triage";
import { agent, HEAD, info, withAgent } from "./testing";

vi.mock("../overview/OverviewPage", () => ({
	OverviewPage: () => <p>The details</p>,
}));
vi.mock("../files/FilesPage", () => ({ FilesPage: () => <p>The files</p> }));

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const SENT = "d".repeat(40);
const URL_ = "https://github.com/acme/widget/pull/12#pullrequestreview-1";
type SentBack = NonNullable<TriageView["sentBack"]>;
const back = (asks: SentBack["asks"], more: Partial<SentBack> = {}) => ({
	at: "2026-01-04T09:00:00Z",
	head: SENT,
	url: URL_,
	asks,
	...more,
});
const asked = (i: number, text: string) => ({ id: itemId(i), text });
const ASKS = [
	asked(1, "Attach the dashboard"),
	asked(2, "Add an alert"),
	asked(3, "Test a 503"),
];
const CHECK = { check: "unit" };
const TOLD: SentBack["asks"] = [
	{
		...asked(1, "Attach the dashboard"),
		status: "answered",
		why: "Attached",
		sources: [{ file: "a.ts", range: [3, 9] }, CHECK, CHECK],
	},
	{
		...asked(2, "Add an alert"),
		status: "partly",
		why: "Only in `staging`",
		sources: [{ description: "Alerts on staging" }],
	},
	{
		...asked(3, "Test a 503"),
		status: "open",
		why: "No new test",
		sources: [],
	},
];
const view = (sentBack: SentBack, more: Partial<TriageView> = {}) =>
	triageView({
		head: HEAD,
		sourcesHead: HEAD,
		path: {
			path: "send-back",
			head: SENT,
			at: sentBack.at,
			post: { state: "posted", clientId: "tri.x", url: URL_ },
		},
		analysis: shownAnalysis(HEAD),
		sentBack,
		sourceFiles: ["a.ts"],
		sourceLinks: { [sourceKey(CHECK)]: { state: "pending" } },
		...more,
	});
const NAME = "Since you sent it back";
const section = () => screen.findByRole("region", { name: NAME });
const rows = async () => within(await section()).getAllByRole("listitem");
const mark = (row: HTMLElement | undefined) =>
	within(row as HTMLElement).getAllByRole("img")[0] as HTMLElement;
/** Whether `a` is before `b` on the page. */
const precedes = (a: Element, b: Element) =>
	(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe("Since you sent it back", () => {
	it("each ask with what became of it: a named mark in its colour, why, and its sources as chips", async () => {
		withAgent({ view: view(back(TOLD)) });
		const [one, two, three] = await rows();
		expect(mark(one)).toHaveAccessibleName("Answered");
		expect(mark(two)).toHaveAccessibleName("Partly answered");
		expect(mark(three)).toHaveAccessibleName("Still open");
		expect([one, two, three].map((r) => r?.dataset.status)).toEqual([
			"answered",
			"partly",
			"open",
		]);
		expect(mark(one).parentElement).toHaveClass("text-ok");
		expect(mark(two).parentElement).toHaveClass("text-warn");
		expect(mark(three).parentElement).toHaveClass("text-bad");
		expect(one).toHaveTextContent("Attach the dashboard");
		expect(one).toHaveTextContent("Attached");
		expect(within(two as HTMLElement).getByText("staging").tagName).toBe(
			"CODE",
		);
		// The same source twice is one chip, and what crb hasn't read is loading.
		const chips = (one as HTMLElement).querySelectorAll("[data-source]");
		expect([...chips].map((c) => c.getAttribute("data-source"))).toEqual([
			"file",
			"check",
		]);
		await waitFor(() =>
			expect(chips[0]?.getAttribute("href")).toContain("a.ts"),
		);
		expect(chips[1]).toHaveAttribute("aria-busy", "true");
		expect(two?.querySelector('button[data-source="quote"]')).not.toBeNull();
		expect(three?.querySelector("[data-source]")).toBeNull();
	});

	it("comes before the summary, links to the review on GitHub and takes the Sent back line's place", async () => {
		withAgent({ view: view(back(TOLD)) });
		const since = await section();
		expect(
			precedes(since, screen.getByRole("region", { name: "Summary" })),
		).toBe(true);
		expect(
			within(since).getByRole("link", { name: "View on GitHub" }),
		).toHaveAttribute("href", URL_);
		expect(screen.queryByTestId("sent-back")).toBeNull();
	});

	it("before a new analysis every mark is neutral, with no count; while one runs the section stays as it is", async () => {
		const { now, poll } = withAgent({
			view: view(back(ASKS), {
				analysis: shownAnalysis(SENT, { older: true }),
			}),
		});
		for (const row of await rows()) {
			expect(mark(row)).toHaveAccessibleName("Not checked yet");
			expect(row.dataset.status).toBe("unchecked");
			expect(row.querySelector('[class*="-ok"]')).toBeNull();
			expect(row.querySelector('[class*="-warn"]')).toBeNull();
			expect(row.querySelector('[class*="-bad"]')).toBeNull();
		}
		const was = await section();
		const html = was.innerHTML;
		expect(was.querySelector("h3")).toHaveTextContent(
			/^Since you sent it back$/,
		);
		now.view = {
			...now.view,
			rev: "2".repeat(40),
			run: { state: "running" },
		};
		now.says = agent({ triageRev: now.view.rev });
		await poll();
		await screen.findByRole("status", { name: /is analyzing/ });
		expect(await section()).toBe(was);
		expect(was.innerHTML).toBe(html);
	});

	it.each([
		["nothing asked", null],
		["one waiting", { state: "waiting" as const }],
		["one running", { state: "running" as const }],
		["one failed", { state: "failed" as const, error: "It crashed" }],
	])("shows with no analysis at all too, first: %s", async (_, run) => {
		withAgent({ view: view(back(ASKS), { analysis: null, run }) });
		const all = await rows();
		expect(all).toHaveLength(3);
		expect(mark(all[0])).toHaveAccessibleName("Not checked yet");
		expect(
			precedes(
				await section(),
				screen.getByRole("region", { name: "Ask the author" }),
			),
		).toBe(true);
	});

	it.each([
		["merged on the push the triage is of", "MERGED", HEAD, "Not checked yet"],
		["merged on a later push", "MERGED", "c".repeat(40), "Not checked"],
		["closed on a later push", "CLOSED", "c".repeat(40), "Not checked"],
		["open", null, "c".repeat(40), "Not checked yet"],
	] as const)(
		"an unchecked ask says yet only while an analysis of the last push can come: %s",
		async (_, state, currentHead, says) => {
			const session = {
				...info,
				currentHead,
				ended: state && { state, at: null, by: null },
			};
			for (const analysis of [null, shownAnalysis(SENT, { older: true })]) {
				withAgent({
					view: view(back(ASKS), { analysis }),
					answers: { "/api/session": () => Response.json(session) },
				});
				await waitFor(async () => {
					for (const row of await rows()) {
						expect(mark(row)).toHaveAccessibleName(says);
						expect(row.dataset.status).toBe("unchecked");
					}
				});
				cleanup();
			}
		},
	);

	it("an analysis older than the PR's head keeps what it said, beside its Older push chip", async () => {
		withAgent({
			view: view(back(TOLD), {
				analysis: shownAnalysis("c".repeat(40), { older: true }),
			}),
		});
		expect(mark((await rows())[0])).toHaveAccessibleName("Answered");
		expect(
			within(screen.getByRole("group", { name: "Analysis" })).getByText(
				"Older push",
			),
		).toBeInTheDocument();
	});

	it("an ask reads as it was posted, whatever the box holds by now", async () => {
		withAgent({
			view: view(back(ASKS.slice(0, 1)), {
				asks: [shownAsk(1, { text: { value: "Changed since", by: "human" } })],
			}),
		});
		const [row] = await rows();
		expect(row).toHaveTextContent("Attach the dashboard");
		expect(row).not.toHaveTextContent("Changed since");
	});

	it("no section with no asks, nor before the head moved", async () => {
		for (const sentBack of [back([]), null]) {
			withAgent({ view: triageView({ ...view(back([])), sentBack }) });
			await screen.findByRole("region", { name: "Summary" });
			expect(screen.queryByRole("region", { name: NAME })).toBeNull();
			cleanup();
		}
	});

	it("one that posted nothing has no link; an address that isn't one is none", async () => {
		const { url: _, ...unposted } = back(TOLD);
		for (const sentBack of [
			unposted,
			back(TOLD, { url: "javascript:alert(1)" }),
		]) {
			withAgent({ view: view(sentBack) });
			expect(within(await section()).queryByText("View on GitHub")).toBeNull();
			cleanup();
		}
	});

	it("an ask and a why are text: no HTML, no link of theirs", async () => {
		const hostile =
			'<img src=x onerror="alert(1)"> [go](javascript:alert(2)) <script>alert(3)</script>';
		withAgent({
			view: view(
				back([
					{ ...asked(1, hostile), status: "open", why: hostile, sources: [] },
				]),
			),
		});
		const since = await section();
		const [row] = await rows();
		expect(row?.textContent?.split(hostile)).toHaveLength(3);
		expect(row?.querySelector("img, script, a")).toBeNull();
		expect(since.innerHTML).not.toMatch(/<img|<script/);
	});
});

describe("Sent back, of a Send Back that posted nothing (a preset's)", () => {
	const path = { path: "send-back", head: HEAD, at: "2026-01-06T09:00:00Z" };

	it("shows on the head it was made on, with no link", async () => {
		withAgent({
			view: triageView({ path: path as never, analysis: shownAnalysis(HEAD) }),
		});
		const line = await screen.findByTestId("sent-back");
		expect(line).toHaveTextContent("Sent back");
		expect(within(line).queryByRole("link")).toBeNull();
	});

	it("not once the head moved past it", async () => {
		withAgent({ view: view(back(ASKS), { path: path as never }) });
		await section();
		await act(async () => {});
		expect(screen.queryByTestId("sent-back")).toBeNull();
	});
});
