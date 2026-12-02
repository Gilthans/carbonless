// @vitest-environment jsdom
import {
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	HIDDEN_POLL_MS,
	installHiddenPolling,
	useHiddenTick,
} from "./hiddenPoll";

let visibility: DocumentVisibilityState = "visible";
const setVisibility = (v: DocumentVisibilityState) => {
	visibility = v;
	document.dispatchEvent(new Event("visibilitychange"));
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
