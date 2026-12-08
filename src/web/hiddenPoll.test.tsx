// @vitest-environment jsdom
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_PAGE_IDLE_MS, AGENT_POLL_MS } from "../shared/agent";
import {
	HIDDEN_CHECK_MS,
	HIDDEN_POLL_MS,
	HIDDEN_READ_RETRIES,
	HIDDEN_RETRY_MS,
	hiddenRead,
	installHiddenPolling,
	useHiddenTick,
} from "./hiddenPoll";

let visibility: DocumentVisibilityState = "visible";
const setVisibility = (v: DocumentVisibilityState) => {
	visibility = v;
	document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
};

beforeEach(() => {
	vi.useFakeTimers();
	visibility = "visible";
	vi.spyOn(document, "visibilityState", "get").mockImplementation(
		() => visibility,
	);
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const appClient = () =>
	new QueryClient({
		defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
	});

describe("useHiddenTick", () => {
	it("ticks once every HIDDEN_POLL_MS of a hidden spell, never while visible, and starts over on each spell", async () => {
		const ticks: number[] = [];
		function T() {
			ticks.push(useHiddenTick());
			return null;
		}
		render(<T />);
		await act(async () => vi.advanceTimersByTimeAsync(3 * HIDDEN_POLL_MS));
		expect(ticks.at(-1)).toBe(0);
		act(() => setVisibility("hidden"));
		await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS - 1));
		expect(ticks.at(-1)).toBe(0);
		await act(async () => vi.advanceTimersByTimeAsync(1));
		const first = ticks.at(-1) ?? 0;
		expect(first).toBeGreaterThan(0);
		await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS));
		const second = ticks.at(-1) ?? 0;
		expect(second).toBeGreaterThan(first);
		// Shown: 0; hidden again: a whole interval before the next tick.
		act(() => setVisibility("visible"));
		expect(ticks.at(-1)).toBe(0);
		await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS / 2));
		act(() => setVisibility("hidden"));
		await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS - 1));
		expect(ticks.at(-1)).toBe(0);
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expect(ticks.at(-1)).toBeGreaterThan(second);
	});
});

describe("the hidden tick and the agent's page idle time", () => {
	it("a hidden tab's read comes well inside the page idle time, retries and a late check included", () => {
		// Chrome aligns a hidden tab's timers to the minute: 60 s more.
		const latest =
			HIDDEN_POLL_MS +
			HIDDEN_CHECK_MS +
			HIDDEN_READ_RETRIES * HIDDEN_RETRY_MS +
			AGENT_POLL_MS +
			60_000;
		expect(latest).toBeLessThan(AGENT_PAGE_IDLE_MS);
	});
});

describe("useHiddenTick by the wall clock", () => {
	function T({ out }: { out: number[] }) {
		out.push(useHiddenTick());
		return null;
	}

	it("a sleep the timers don't count: the tick is due by Date.now(), at the next check", async () => {
		const ticks: number[] = [];
		render(<T out={ticks} />);
		act(() => setVisibility("hidden"));
		// The machine sleeps: the clock moves, no timer runs.
		vi.setSystemTime(Date.now() + HIDDEN_POLL_MS);
		expect(ticks.at(-1)).toBe(0);
		await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_CHECK_MS));
		expect(ticks.at(-1)).toBeGreaterThan(0);
	});

	it("a remount while hidden keeps the spell's start", async () => {
		const ticks: number[] = [];
		const first = render(<T out={ticks} />);
		act(() => setVisibility("hidden"));
		await act(async () =>
			vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS - 5 * HIDDEN_CHECK_MS),
		);
		first.unmount();
		render(<T out={ticks} />);
		await act(async () => vi.advanceTimersByTimeAsync(5 * HIDDEN_CHECK_MS));
		expect(ticks.at(-1)).toBeGreaterThan(0);
	});

	it("after the last listener left, a new one starts with no tick", async () => {
		const ticks: number[] = [];
		const first = render(<T out={ticks} />);
		act(() => setVisibility("hidden"));
		await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS));
		expect(ticks.at(-1)).toBeGreaterThan(0);
		first.unmount();
		// Shown with nobody listening.
		visibility = "visible";
		const later: number[] = [];
		render(<T out={later} />);
		expect(later).toEqual(later.map(() => 0));
	});
});

describe("hiddenRead", () => {
	it("tries a failed read again, a bounded number of times", async () => {
		// A blip: tried again, answered.
		let calls = 0;
		const blip = hiddenRead(async () => {
			calls++;
			if (calls === 1) throw new Error("blip");
			return "ok";
		});
		const blipped = blip.catch((e: Error) => e.message);
		await vi.advanceTimersByTimeAsync(HIDDEN_RETRY_MS);
		expect(await blipped).toBe("ok");
		expect(calls).toBe(2);
		// Every try failing: at most HIDDEN_READ_RETRIES more.

		let down = 0;
		const failing = hiddenRead(async () => {
			down++;
			throw new Error("down");
		});
		const settled = failing.catch((e: Error) => e.message);
		await vi.advanceTimersByTimeAsync(10 * HIDDEN_RETRY_MS);
		expect(await settled).toBe("down");
		expect(down).toBe(HIDDEN_READ_RETRIES + 1);
	});
});

describe("installHiddenPolling", () => {
	const POLL_MS = 5000;

	function setup(options: { intervalMs?: number | false; enabled?: boolean }) {
		const client = appClient();
		const uninstall = installHiddenPolling(client);
		const fetchMock = vi.fn(async () => "ok");
		function Poll() {
			useQuery({
				queryKey: ["poll"],
				queryFn: fetchMock,
				refetchInterval: () => options.intervalMs ?? POLL_MS,
				enabled: options.enabled ?? true,
			});
			return null;
		}
		render(
			<QueryClientProvider client={client}>
				<Poll />
			</QueryClientProvider>,
		);
		return { fetchMock, uninstall };
	}

	it("a hidden tab skips its polls; shown again, a poll that missed a tick runs at once", async () => {
		const { fetchMock, uninstall } = setup({});
		await act(async () => vi.advanceTimersByTimeAsync(0));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		act(() => setVisibility("hidden"));
		await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		act(() => setVisibility("visible"));
		await act(async () => vi.advanceTimersByTimeAsync(0));
		expect(fetchMock).toHaveBeenCalledTimes(2);
		// And back to its own rate.
		await act(async () => vi.advanceTimersByTimeAsync(POLL_MS));
		expect(fetchMock).toHaveBeenCalledTimes(3);
		uninstall();
	});

	it("shown before a tick was missed: no extra read", async () => {
		const { fetchMock, uninstall } = setup({});
		await act(async () => vi.advanceTimersByTimeAsync(0));
		act(() => setVisibility("hidden"));
		await act(async () => vi.advanceTimersByTimeAsync(POLL_MS / 2));
		act(() => setVisibility("visible"));
		await act(async () => vi.advanceTimersByTimeAsync(0));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		uninstall();
	});

	it("a query that doesn't poll, or is disabled, isn't read on show", async () => {
		for (const options of [
			{ intervalMs: false as const },
			{ enabled: false },
		]) {
			const { fetchMock, uninstall } = setup(options);
			await act(async () => vi.advanceTimersByTimeAsync(0));
			const before = fetchMock.mock.calls.length;
			act(() => setVisibility("hidden"));
			await act(async () => vi.advanceTimersByTimeAsync(HIDDEN_POLL_MS));
			act(() => setVisibility("visible"));
			await act(async () => vi.advanceTimersByTimeAsync(0));
			expect(fetchMock.mock.calls.length).toBe(before);
			uninstall();
			cleanup();
		}
	});
});
