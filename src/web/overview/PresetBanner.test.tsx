// @vitest-environment jsdom

import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { triageView } from "../../../test/triage";
import { GALLERY_TEXT } from "../../shared/preset/marker";
import type { PresetInfo, SessionInfo } from "../../shared/types";
import { presetQuery, sessionQuery, triageQuery } from "../api";
import { PageActive } from "../pageActive";
import { PRESET_ICON_LABEL, PresetBanner, resetLanding } from "./PresetBanner";

const applied: PresetInfo = {
	name: "carried-lines-tick",
	state: "applied",
	commit: "1a2b3c4",
	appliedAt: Date.parse("2026-12-01T10:00:00Z"),
	patchsets: { applied: 3, of: 3 },
	changed: false,
	updated: false,
	dropped: [],
	error: null,
	otherReviewers: false,
	actions: true,
	replacedBy: null,
};

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function show(preset: PresetInfo | null) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(sessionQuery.queryKey, {
		viewer: "dan",
		patchsets: [],
		...(preset ? { preset } : {}),
	} as unknown as SessionInfo);
	client.setQueryData(presetQuery.queryKey, preset);
	return render(
		<QueryClientProvider client={client}>
			<PresetBanner />
		</QueryClientProvider>,
	);
}

const banner = () => screen.getByTestId("preset-banner");
const reset = () => screen.queryByRole("button", { name: "Reset to preset" });

describe("PresetBanner", () => {
	it("renders nothing without a preset", () => {
		show(null);
		expect(screen.queryByTestId("preset-banner")).toBeNull();
	});

	it("applied, unchanged: the stamp, the gallery text and the name; no Reset", () => {
		show(applied);
		expect(
			within(banner()).getByRole("img", { name: PRESET_ICON_LABEL }),
		).toBeTruthy();
		expect(banner().textContent).toContain(GALLERY_TEXT);
		expect(banner().textContent).toContain("carried-lines-tick");
		expect(banner().textContent).not.toContain("changed");
		expect(reset()).toBeNull();
	});

	it("says exactly the owner's sentence (2026-12-07)", () => {
		show(applied);
		expect(
			screen.getByText(
				"This is a gallery PR, with simulated actions. No actions can be made on your behalf in other places.",
			),
		).toBeTruthy();
		expect(banner().textContent).not.toContain("Pre-made marks");
	});

	it("the case name in gray at the bottom, as text, wrapping (the owner, 2026-12-08)", () => {
		show({
			...applied,
			name: "<b>a-very-long-case-name-without-any-break</b>",
		});
		const line = screen.getByTestId("preset-case");
		expect(line.textContent).toBe(
			"<b>a-very-long-case-name-without-any-break</b>",
		);
		expect(line.querySelector("b")).toBeNull();
		expect(line.className).toContain("text-muted");
		expect(line.className).toContain("[overflow-wrap:anywhere]");
		// Its own row, the last thing in the banner.
		expect(line.className).toContain("basis-full");
		const content = screen.getByTestId("preset-banner-content");
		expect(content.lastElementChild).toBe(line);
		cleanup();
		// Shown when the preset couldn't load too.
		show({ ...applied, state: "error", error: "x" });
		expect(screen.getByTestId("preset-case").textContent).toBe(
			"carried-lines-tick",
		);
	});

	it("a Reset lands on the new review's Overview, never a comparison of the old one", () => {
		window.history.replaceState(null, "", "/r/old/files?key=k&ps=3&from=1");
		expect(resetLanding("01hz0000000000000000000000")).toBe(
			"/r/01hz0000000000000000000000?key=k",
		);
		window.history.replaceState(null, "", "/");
	});

	it("changed: · changed and Reset", () => {
		show({ ...applied, changed: true });
		expect(banner().textContent).toContain("· changed");
		expect(reset()).not.toBeNull();
	});

	it("dropped marks: a warning chip that lists them", () => {
		show({
			...applied,
			dropped: [
				{ patchset: 2, file: "a.ts", line: "x()", why: "no changed line" },
				{ patchset: 3, file: "b.ts", line: null, why: "no file b.ts" },
			],
		});
		expect(banner().textContent).toContain("2 marks didn't apply");
		show({
			...applied,
			dropped: [{ patchset: 2, file: "a.ts", line: "x()", why: "gone" }],
		});
		expect(screen.getByText("1 mark didn't apply")).toBeTruthy();
	});

	it("a dropped triage (CAR-604): counted apart, its patch set and why in the list, and Reset to try again", async () => {
		const triage = {
			triage: true as const,
			patchset: 2,
			file: null,
			line: null,
			why: 'value 1: source 1: no check "<b>x</b>"',
		};
		show({ ...applied, dropped: [triage] });
		await userEvent.hover(screen.getByText("1 triage didn't apply"));
		const row = await screen.findByText(/^PS2 triage \(value 1: source 1/);
		expect(row.textContent).toBe(
			'PS2 triage (value 1: source 1: no check "<b>x</b>")',
		);
		expect(reset()).not.toBeNull();
		cleanup();
		show({
			...applied,
			dropped: [
				{ patchset: 1, file: "a.ts", line: "x", why: "gone" },
				{ patchset: 2, file: "a.ts", line: "y", why: "gone" },
				triage,
			],
		});
		expect(screen.getByText("2 marks and 1 triage didn't apply")).toBeTruthy();
	});

	it("Try again: applying until the preset's triage is read, never idle before it (CAR-604)", async () => {
		let answer: (r: Response) => void = () => {};
		const failed: PresetInfo = { ...applied, state: "error", error: "x" };
		let preset = failed;
		fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
			if (String(url).includes("/triage")) {
				return new Promise<Response>((resolve) => {
					answer = resolve;
				});
			}
			if (init?.method === "POST") preset = applied;
			return Response.json({ viewer: "dan", patchsets: [], preset });
		});
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(sessionQuery.queryKey, {
			viewer: "dan",
			patchsets: [],
			preset,
		} as unknown as SessionInfo);
		client.setQueryData(triageQuery.queryKey, triageView());
		const Page = () => {
			useQuery({ ...triageQuery, staleTime: Number.POSITIVE_INFINITY });
			return <PresetBanner />;
		};
		render(
			<QueryClientProvider client={client}>
				<Page />
			</QueryClientProvider>,
		);
		await userEvent.click(
			await screen.findByRole("button", { name: "Try again" }),
		);
		await waitFor(() =>
			expect(client.getQueryData(sessionQuery.queryKey)?.preset?.state).toBe(
				"applied",
			),
		);
		expect(banner().getAttribute("aria-busy")).toBe("true");
		act(() => answer(Response.json(triageView())));
		await waitFor(() => expect(banner().getAttribute("aria-busy")).toBeNull());
	});

	it("applied in part: PS2 of 4 and Reset", () => {
		show({ ...applied, patchsets: { applied: 2, of: 4 } });
		expect(banner().textContent).toContain("PS2 of 4");
		expect(reset()).not.toBeNull();
	});

	it("rebuilt: · preset updated and Reset", () => {
		show({ ...applied, updated: true });
		expect(banner().textContent).toContain("· preset updated");
		expect(reset()).not.toBeNull();
	});

	it("while the rebuilt check runs: a spinner in Reset's slot, never 'unchanged' alone", () => {
		show({ ...applied, updated: null });
		expect(
			screen.getByRole("status", { name: "Checking the preset" }),
		).toBeTruthy();
		expect(reset()).toBeNull();
	});

	it("couldn't load: the reason and Try again", () => {
		show({
			...applied,
			state: "error",
			commit: null,
			patchsets: null,
			error: "commit 1a2b3c4 not found",
		});
		expect(banner().textContent).toContain("Preset couldn't load");
		expect(banner().textContent).toContain("commit 1a2b3c4 not found");
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
		expect(reset()).toBeNull();
	});

	it("started without it: Preset available and Reset", () => {
		show({ ...applied, state: "available", commit: null, patchsets: null });
		expect(banner().textContent).toContain("Preset available");
		expect(reset()).not.toBeNull();
	});

	it("Cancel sends nothing; the confirm names other reviewers only when there are", async () => {
		const user = userEvent.setup();
		show({ ...applied, changed: true });
		await user.click(reset() as HTMLElement);
		const dialog = screen.getByTestId("preset-reset-confirm");
		expect(dialog.textContent).toContain(
			"Your marks, patch sets and triage go back to the preset's. GitHub comments and verdicts stay.",
		);
		expect(dialog.textContent).not.toContain(
			"Other reviewers here start over too.",
		);
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		// Only reads (the facts on mount): no reset was asked.
		expect(
			fetchMock.mock.calls.filter(([url]) => String(url).includes("/preset/")),
		).toEqual([]);
		cleanup();
		show({ ...applied, changed: true, otherReviewers: true });
		await user.click(reset() as HTMLElement);
		expect(screen.getByTestId("preset-reset-confirm").textContent).toContain(
			"Other reviewers here start over too.",
		);
	});

	it("applying: the banner busy with its spinner laid over it (its height kept), no Reset", async () => {
		const user = userEvent.setup();
		fetchMock.mockImplementation(() => new Promise(() => {}));
		show({ ...applied, changed: true });
		await user.click(reset() as HTMLElement);
		await user.click(screen.getByTestId("preset-reset-yes"));
		expect(banner().getAttribute("aria-busy")).toBe("true");
		expect(
			screen.getByRole("status", { name: "Applying preset…" }),
		).toBeTruthy();
		// The content stays under the opaque overlay (nothing moves), hidden
		// from assistive tech: no Reset to reach.
		expect(banner().textContent).toContain(GALLERY_TEXT);
		const content = screen.getByTestId("preset-banner-content");
		expect(content.getAttribute("aria-hidden")).toBe("true");
		expect(content.textContent).toContain(GALLERY_TEXT);
		expect(reset()).toBeNull();
	});

	it("W1: without actions (a closed PR, an earlier review) it telegraphs only; an earlier review links the current one", () => {
		show({
			...applied,
			changed: true,
			actions: false,
			replacedBy: "01hz0000000000000000000000",
		});
		expect(banner().textContent).toContain(GALLERY_TEXT);
		expect(banner().textContent).toContain("· replaced");
		expect(reset()).toBeNull();
		expect(
			screen.getByRole("link", { name: "Current review" }).getAttribute("href"),
		).toBe("/r/01hz0000000000000000000000");
		cleanup();
		show({ ...applied, state: "error", actions: false, error: "x" });
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});

	it("W2: while its facts are read again, Reset's slot spins: never 'unchanged' before the answer", () => {
		fetchMock.mockImplementation(() => new Promise(() => {}));
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		client.setQueryData(sessionQuery.queryKey, {
			viewer: "dan",
			patchsets: [],
			preset: applied,
		} as unknown as SessionInfo);
		render(
			<QueryClientProvider client={client}>
				<PresetBanner />
			</QueryClientProvider>,
		);
		expect(
			screen.getByRole("status", { name: "Checking the preset" }),
		).toBeTruthy();
		expect(reset()).toBeNull();
	});

	it("on two kept pages, a newer session is asked about once, by the page showing", async () => {
		// The clock moves only as an answer comes: one second later each.
		vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
		const session = { viewer: "dan", patchsets: [], preset: applied };
		fetchMock.mockImplementation(async () => {
			vi.setSystemTime(Date.now() + 1_000);
			return Response.json(session);
		});
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, staleTime: Infinity } },
		});
		client.setQueryData(sessionQuery.queryKey, session as never);
		const pages = (showing: "a" | "b") => (
			<QueryClientProvider client={client}>
				{(["a", "b"] as const).map((page) => (
					<PageActive key={page} value={page === showing}>
						<PresetBanner />
					</PageActive>
				))}
			</QueryClientProvider>
		);
		const { rerender } = render(pages("a"));
		await waitFor(() => expect(client.isFetching()).toBe(0));
		fetchMock.mockClear();
		act(() => {
			vi.setSystemTime(Date.now() + 1_000);
			client.setQueryData(sessionQuery.queryKey, { ...session } as never);
		});
		await waitFor(() => expect(client.isFetching()).toBe(0));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		// The other page's banner has that answer when it shows.
		rerender(pages("b"));
		await waitFor(() => expect(client.isFetching()).toBe(0));
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("renders a hostile name and dropped line as text", async () => {
		show({
			...applied,
			name: "<img src=x onerror=alert(1)>",
			dropped: [
				{ patchset: 1, file: "<img src=y>", line: "<img src=z>", why: "x" },
			],
		});
		// The dropped list opened (focus), its file and line as text too.
		await userEvent.setup().click(screen.getByTestId("preset-dropped"));
		expect(document.body.textContent).toContain("<img src=y>: <img src=z>");
		expect(document.querySelector("img")).toBeNull();
		expect(banner().textContent).toContain("<img src=x onerror=alert(1)>");
	});
});
