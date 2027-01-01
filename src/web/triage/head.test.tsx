// @vitest-environment jsdom
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	byAgent,
	itemId,
	shownAnalysis,
	shownAsk,
	shownEvidence,
	triageView,
} from "../../../test/triage";
import type { TriageView } from "../../shared/triage";
import type { SessionInfo } from "../../shared/types";
import { takeTriageAsk } from "../agent/triageAsk";
import { sessionQuery } from "../api";
import { pathToast, pressProblem } from "./pathNote";
import { type Answer, HEAD, info, overview, SIZE, withAgent } from "./testing";

vi.mock("../overview/OverviewPage", () => ({
	OverviewPage: () => <p>The details</p>,
}));
vi.mock("../files/FilesPage", () => ({ FilesPage: () => <p>The files</p> }));

afterEach(() => {
	cleanup();
	act(() => {
		pathToast.show(null);
		pressProblem.show(null);
	});
	vi.unstubAllGlobals();
});

/** The PR's head, pushed since patch set 1 (HEAD), which the review is on. */
const PUSHED = "e".repeat(40);
const ON_PS1: SessionInfo = {
	...info,
	currentHead: PUSHED,
	patchset: 1,
	patchsets: [
		{
			number: 1,
			head: HEAD,
			mergeBase: "a".repeat(40),
			revision: "r1",
			baseBranch: "main",
			startedAt: 1,
			since: null,
			shape: null,
			commits: 1,
		},
	],
	head: {
		oid: PUSHED,
		mergeBase: "a".repeat(40),
		baseBranch: "main",
		commits: 1,
	},
};
const ofPush = (more: Partial<TriageView> = {}) =>
	triageView({
		head: PUSHED,
		sourcesHead: PUSHED,
		size: { files: 9, additions: 90, deletions: 9 },
		asks: [shownAsk(1, { text: byAgent("Attach the dashboard") })],
		analysis: shownAnalysis(PUSHED),
		...more,
	});
const open = (
	view = ofPush(),
	answers: Record<string, () => Answer> = {},
	session = ON_PS1,
) =>
	withAgent({
		view,
		answers: { "/api/session": () => Response.json(session), ...answers },
	});
describe("the triage of a head past the review's patch set", () => {
	it("an edit, Send Back and Quick Review name the triage's head, not the patch set's", async () => {
		const refused = () => Response.json({ error: "Not now" }, { status: 400 });
		const { posts } = open(ofPush(), {
			"/api/triage/edit": () => Response.json(ofPush()),
			"/api/triage/path": refused,
		});
		await userEvent.click(await screen.findByText("Attach the dashboard"));
		await userEvent.keyboard(" now{Enter}");
		await waitFor(() => expect(posts).toHaveLength(1));
		await userEvent.click(
			await screen.findByRole("button", { name: /^Send Back/ }),
		);
		await waitFor(() => expect(posts).toHaveLength(2));
		expect(await screen.findByRole("alert")).toHaveTextContent("Not now");
		await userEvent.click(screen.getByRole("link", { name: /^Quick Review/ }));
		await waitFor(() => expect(posts).toHaveLength(3));
		expect(posts.map((p) => (p.body as { head: string }).head)).toEqual([
			PUSHED,
			PUSHED,
			PUSHED,
		]);
	});

	it("while only the ref answered, they name the PR's head the session knows", async () => {
		const own = shownAsk(9, { added: true, text: { value: "O", by: "human" } });
		const { posts } = open(triageView({ asks: [own] }), {
			"/api/triage/path": () => new Response(null, { status: 204 }),
		});
		await screen.findByRole("button", { name: /^Send Back 1 ask/ });
		await userEvent.click(screen.getByRole("link", { name: /^Quick Review/ }));
		await waitFor(() => expect(posts).toHaveLength(1));
		expect(posts[0]?.body).toEqual({ head: PUSHED, path: "quick" });
	});

	it("Analyze again asks for the triage's head", async () => {
		open(ofPush({ analysis: shownAnalysis(HEAD, { older: true }) }));
		expect(await screen.findByText("Older push")).toBeInTheDocument();
		await userEvent.click(
			await screen.findByRole("button", { name: "Analyze again" }),
		);
		const box = await screen.findByRole("textbox", { name: "Ask agent" });
		await waitFor(() => expect(box).not.toHaveValue(""));
		expect(takeTriageAsk((box as HTMLTextAreaElement).value)).toEqual({
			head: PUSHED,
		});
	});

	it("the head check brings a push: the triage is read again, though the review stays on its patch set", async () => {
		const { client, now } = open(
			ofPush({ head: HEAD, analysis: shownAnalysis(HEAD) }),
			{},
			{ ...ON_PS1, currentHead: HEAD, head: null },
		);
		await screen.findByRole("group", { name: "Analysis" });
		expect(screen.queryByText("Older push")).toBeNull();
		now.view = ofPush({ analysis: shownAnalysis(HEAD, { older: true }) });
		act(() => {
			client.setQueryData(sessionQuery.queryKey, ON_PS1);
		});
		expect(await screen.findByText("Older push")).toBeInTheDocument();
	});

	it("a push heard of before the page first knew the head: a triage of the head before it is read again, once", async () => {
		let reads = 0;
		const before = ofPush({ head: HEAD, analysis: shownAnalysis(HEAD) });
		let answer = ofPush({ analysis: shownAnalysis(HEAD, { older: true }) });
		open(before, {
			"/api/triage": () => Response.json(reads++ === 0 ? before : answer),
		});
		expect(await screen.findByText("Older push")).toBeInTheDocument();
		cleanup();
		// A server that can't have the push's diff yet stays on what it has.
		reads = 0;
		answer = before;
		open(before, {
			"/api/triage": () => {
				reads++;
				return Response.json(before);
			},
		});
		await screen.findByRole("group", { name: "Analysis" });
		await waitFor(() => expect(reads).toBe(2));
		await act(async () => {});
		expect(reads).toBe(2);
	});

	it("an edit refused as the PR moved on stays in its box, and saves on the new head once pressed again", async () => {
		let head = PUSHED;
		const moved = "f".repeat(40);
		const { posts, now } = open(ofPush(), {
			"/api/triage/edit": () => {
				if (head === PUSHED) {
					head = moved;
					now.view = ofPush({ head: moved });
					return Response.json(
						{
							error: "The PR moved on. Look at what changed, then try again.",
							code: "triage-head",
							head: moved,
						},
						{ status: 409 },
					);
				}
				return Response.json(ofPush({ head: moved }));
			},
		});
		await userEvent.click(await screen.findByText("Attach the dashboard"));
		await userEvent.keyboard(" now{Enter}");
		expect(await screen.findByText(/The PR moved on/)).toBeInTheDocument();
		const box = screen.getByDisplayValue("Attach the dashboard now");
		await waitFor(() =>
			expect(
				vi
					.mocked(fetch)
					.mock.calls.filter(([u]) => String(u).endsWith("/triage")).length,
			).toBeGreaterThan(1),
		);
		await act(async () => {});
		await userEvent.type(box, "{Enter}");
		await waitFor(() => expect(posts).toHaveLength(2));
		expect(posts[1]?.body).toMatchObject({
			head: moved,
			target: { kind: "ask", id: itemId(1) },
			value: "Attach the dashboard now",
		});
	});

	it("the status row has the push's size, Quick Review that of what it opens", async () => {
		open();
		const status = await screen.findByRole("list", { name: "Status" });
		expect(
			await within(status).findByRole("img", { name: "9 files +90 \u22129" }),
		).toBeInTheDocument();
		expect(
			await screen.findByRole("link", { name: `Quick Review ${SIZE}` }),
		).toBeInTheDocument();
	});

	it("the base alone moved: the status row's size and the chips' files are the view's, not the patch set's", async () => {
		const evidence = shownEvidence(1, { sources: [{ file: "a.ts" }] });
		open(
			ofPush({
				head: HEAD,
				sourcesHead: HEAD,
				size: { files: 1, additions: 3, deletions: 0 },
				sourceFiles: [],
				analysis: shownAnalysis(HEAD, { value: [evidence] }),
			}),
			{},
			{
				...ON_PS1,
				currentHead: HEAD,
				head: {
					oid: HEAD,
					mergeBase: "d".repeat(40),
					baseBranch: "main",
					commits: 0,
				},
			},
		);
		const status = await screen.findByRole("list", { name: "Status" });
		expect(
			await within(status).findByRole("img", { name: "1 file +3 \u22120" }),
		).toBeInTheDocument();
		// The patch set changes a.ts; the PR, over its base now, doesn't.
		expect(await screen.findByRole("link", { name: /^a\.ts/ })).toHaveAttribute(
			"href",
			expect.stringContaining(`/blob/${HEAD}/a.ts`),
		);
	});

	it("once merged, evidence of the last push opens there, not at patch set 1", async () => {
		const evidence = shownEvidence(1, {
			sources: [{ file: "a.ts", range: [120, 130] }],
		});
		open(
			ofPush({
				head: HEAD,
				sourcesHead: PUSHED,
				sourceFiles: ["a.ts"],
				analysis: shownAnalysis(PUSHED, { value: [evidence] }),
			}),
			{},
			{ ...ON_PS1, head: null },
		);
		const chip = await screen.findByRole("link", { name: /^a\.ts:120/ });
		const { searchParams } = new URL(
			chip.getAttribute("href") ?? "",
			"http://test",
		);
		expect(searchParams.get("head")).toBe(PUSHED);
		expect(searchParams.has("ps")).toBe(false);
	});

	it("once merged, with the last push's files unread, the chip goes to GitHub and says so", async () => {
		const evidence = shownEvidence(1, { sources: [{ file: "a.ts" }] });
		open(
			ofPush({
				head: HEAD,
				sourcesHead: PUSHED,
				sourceFilesFailed: true,
				analysis: shownAnalysis(PUSHED, { value: [evidence] }),
			}),
			{},
			{ ...ON_PS1, head: null },
		);
		const chip = await screen.findByRole("link", { name: /^a\.ts/ });
		expect(chip).toHaveAttribute(
			"href",
			expect.stringContaining(`/blob/${PUSHED}/a.ts`),
		);
		await userEvent.hover(chip);
		expect(
			await screen.findByText(/that push's files couldn't be read/),
		).toBeInTheDocument();
	});

	it("until the triage is read the status row's size is loading, never the patch set's", async () => {
		const hold = new Promise<Response>(() => {});
		open(ofPush(), { "/api/triage": () => hold });
		await screen.findByRole("link", { name: `Quick Review ${SIZE}` });
		const status = await screen.findByRole("list", { name: "Status" });
		expect(within(status).getByText("Loading the size")).toBeInTheDocument();
		expect(within(status).queryByRole("img", { name: SIZE })).toBeNull();
	});

	it("a file only the push has opens in Files changed at that head; one only the patch set has, on GitHub there", async () => {
		const evidence = shownEvidence(1, {
			sources: [{ file: "later.ts", range: [3, 4] }, { file: "a.ts" }],
		});
		open(
			ofPush({
				analysis: shownAnalysis(PUSHED, { value: [evidence] }),
				sourceFiles: ["later.ts"],
			}),
		);
		const chip = await screen.findByRole("link", { name: /^later\.ts:3–4/ });
		const at = new URL(chip.getAttribute("href") ?? "", "http://test");
		expect(at.pathname).toMatch(/\/files$/);
		expect(Object.fromEntries(at.searchParams)).toMatchObject({
			path: "later.ts",
			line: "3",
			head: PUSHED,
		});
		expect(screen.getByRole("link", { name: /^a\.ts/ })).toHaveAttribute(
			"href",
			`${overview.url.replace(/\/pull\/.*/, "")}/blob/${PUSHED}/a.ts`,
		);
	});
});
