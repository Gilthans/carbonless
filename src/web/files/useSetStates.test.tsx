// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TriageView } from "../../shared/triage";
import { askAgent, resetAgentWrites } from "../agent/agentWrites";
import {
	closeAgentComposer,
	openAgentComposer,
	resetAgentComposers,
	setAgentComposerText,
} from "../agent/askAgentAction";
import { viewSaverFor } from "../home/viewSaver";
import { draftsFor } from "../threads/drafts";
import { threadWritesFor } from "../threads/threadWrites";
import { fieldEditsFor, fieldKey } from "../triage/fieldEdits";
import { DELAYED_MS } from "./stateSync";
import {
	stateSyncFor,
	useReviewView,
	useSyncStale,
	useSyncState,
	useUnsaved,
	useUnsavedGuard,
} from "./useSetStates";

function Guard() {
	useUnsavedGuard();
	return null;
}

const leave = () => {
	const event = new Event("beforeunload", { cancelable: true });
	window.dispatchEvent(event);
	return event.defaultPrevented;
};

describe("useUnsavedGuard", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("asks before leaving only while a change is unsaved", async () => {
		let answer: (() => void) | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						answer = () =>
							resolve(
								new Response(
									JSON.stringify({
										revision: "r1",
										patchset: 1,
										files: [],
										progress: {},
									}),
								),
							);
					}),
			),
		);
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		expect(leave()).toBe(false);
		await act(async () => {
			void stateSyncFor(client).apply("r1", "a.ts", [
				{ key: "k1", state: "reviewed" },
			]);
		});
		expect(leave()).toBe(true);
		await act(async () => {
			answer?.();
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(stateSyncFor(client).getState().pending.size).toBe(0);
		expect(leave()).toBe(false);
	});

	it("asks while the triage holds a text not saved: typed, on its way or refused (CAR-604)", async () => {
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		const store = fieldEditsFor(client);
		const target = { kind: "summary" } as const;
		const key = fieldKey(target, "text");
		const send = (edit: () => Promise<TriageView>) =>
			act(async () =>
				store.send(key, {
					target,
					field: "text",
					change: { target, field: "text", value: "Mine" },
					value: "Mine",
					clean: (v) => v,
					shown: { value: "Old", by: "ai" },
					what: "the summary",
					edit,
				}),
			);
		// An open box with nothing typed holds nothing.
		act(() => store.set(key, { open: true }));
		expect(leave()).toBe(false);
		act(() => store.set(key, { draft: "Mine" }));
		expect(leave()).toBe(true);
		await send(() => Promise.reject(new Error("Not saved: no")));
		expect(store.get(key)).toMatchObject({
			error: "Not saved: no",
			out: false,
		});
		expect(leave()).toBe(true);
		let land: (view: TriageView) => void = () => {};
		await send(
			() =>
				new Promise((resolve) => {
					land = resolve;
				}),
		);
		expect(leave()).toBe(true);
		await act(async () => land({} as TriageView));
		expect(leave()).toBe(false);
	});

	it("asks while Home's view list isn't saved yet (nothing resends it after the page)", async () => {
		let answer: (() => void) | undefined;
		vi.stubGlobal(
			"fetch",
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						answer = () =>
							resolve(
								Response.json({
									viewer: { login: "dan", avatarUrl: "" },
									view: { name: "My PRs", repos: ["acme/api"] },
									configProblems: [],
									viewerError: null,
									refreshMinutes: 2,
									startedRepos: [],
								}),
							);
					}),
			),
		);
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		expect(leave()).toBe(false);
		await act(async () => {
			viewSaverFor(client).save(["acme/api"]);
		});
		expect(leave()).toBe(true);
		await act(async () => {
			answer?.();
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(viewSaverFor(client).snapshot().intended).toBeNull();
		expect(leave()).toBe(false);
	});

	it("never asks for drafts storage keeps; asks while it can't keep them", () => {
		localStorage.clear();
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		const drafts = draftsFor(client);
		// Not yet bound to a PR: memory is all there is.
		act(() => drafts.setText("T1", "   "));
		expect(leave()).toBe(false);
		act(() => drafts.setText("T1", "Half a thought"));
		expect(leave()).toBe(true);
		// In storage now: a reload brings it back.
		act(() => drafts.bind("crb:drafts:o/r#1"));
		expect(leave()).toBe(false);
		act(() => drafts.setEdit("T1", "c1", "Old", "Old and new"));
		act(() =>
			drafts.setNew(
				"n1",
				{ path: "a.ts", commit: "c", subject: "file" },
				"A new thread",
			),
		);
		expect(leave()).toBe(false);
		act(() => drafts.setText("T1", ""));
		expect(leave()).toBe(false);
	});

	it("asks while an Ask agent composer holds a question not yet asked: not once it is sent, cancelled or cleared", async () => {
		localStorage.clear();
		resetAgentComposers();
		resetAgentWrites();
		const answers: ((status: number) => void)[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						answers.push((status) =>
							resolve(
								new Response(
									JSON.stringify(
										status === 200
											? {
													id: "A1",
													anchor: span,
													messages: [],
													resolved: false,
												}
											: { error: "No agent here" },
									),
									{ status },
								),
							),
						);
					}),
			),
		);
		const span = {
			path: "a.ts",
			commit: "c".repeat(40),
			subject: "line" as const,
			side: "RIGHT" as const,
			line: 3,
		};
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		try {
			// Open and empty, or only spaces: nothing to lose.
			let id = "";
			act(() => {
				id = openAgentComposer(span);
			});
			expect(leave()).toBe(false);
			act(() => setAgentComposerText(id, "  \n"));
			expect(leave()).toBe(false);
			act(() => setAgentComposerText(id, "Why a lock?"));
			expect(leave()).toBe(true);
			// Cleared: clean again.
			act(() => setAgentComposerText(id, ""));
			expect(leave()).toBe(false);
			act(() => setAgentComposerText(id, "Why a lock?"));
			expect(leave()).toBe(true);
			// Cancelled (the composer closed): clean.
			act(() => closeAgentComposer(id));
			expect(leave()).toBe(false);
			// Asked: on its way, it isn't the page's to keep.
			act(() => {
				id = openAgentComposer(span, undefined, "Why a lock?");
			});
			expect(leave()).toBe(true);
			act(() => askAgent(client, span, "Why a lock?", id));
			expect(leave()).toBe(false);
			// Refused: the text is only in the box again.
			await act(async () => {
				answers.shift()?.(400);
				await new Promise((r) => setTimeout(r, 0));
			});
			expect(leave()).toBe(true);
			// Asked again, and answered: the composer closes.
			act(() => askAgent(client, span, "Why a lock?", id));
			expect(leave()).toBe(false);
			await act(async () => {
				answers.shift()?.(200);
				await new Promise((r) => setTimeout(r, 0));
			});
			expect(leave()).toBe(false);
		} finally {
			resetAgentComposers();
			resetAgentWrites();
		}
	});

	it("asks while drafts can't reach storage (it throws)", () => {
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		const setItem = vi
			.spyOn(Storage.prototype, "setItem")
			.mockImplementation(() => {
				throw new Error("quota");
			});
		try {
			act(() => draftsFor(client).bind("crb:drafts:o/r#2"));
			act(() => draftsFor(client).setText("T1", "Half a thought"));
			expect(leave()).toBe(true);
		} finally {
			setItem.mockRestore();
		}
	});

	it("asks for a resolve or a delete not yet on GitHub, never for a reply its draft resends", async () => {
		localStorage.clear();
		const answers: (() => void)[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(path: string) =>
					new Promise<Response>((resolve) => {
						answers.push(() =>
							resolve(
								new Response(
									JSON.stringify({
										threadId: "T1",
										resolved: path.endsWith("/resolved"),
										commentCount: 2,
										lastActivityAt: "2026-01-01T00:00:00Z",
										attention: [],
										yourTurn: false,
										viewerCan: { reply: true, resolve: true, unresolve: true },
										comments: { threadId: "T1", comments: [{ id: "c1" }] },
									}),
								),
							),
						);
					}),
			),
		);
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		client.setQueryData(["overview"], { readId: "r1" });
		client.setQueryData(["comments", "r1", "T1"], {
			threadId: "T1",
			comments: [{ id: "c1" }],
		});
		const writes = threadWritesFor(client);
		act(() => writes.drafts.bind("crb:drafts:o/r#3"));
		act(() => writes.setResolved("T1", true));
		expect(leave()).toBe(true);
		await act(async () => {
			answers.shift()?.();
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(leave()).toBe(false);
		// Sent and unconfirmed, it's kept as a draft: the next page resends it.
		act(() => writes.reply("T1", "Fixed"));
		expect(writes.state().busy).toBe(true);
		expect(leave()).toBe(false);
		await act(async () => {
			answers.shift()?.();
			await new Promise((r) => setTimeout(r, 0));
		});
		// A delete in its undo window: nothing sent yet, a reload would lose it.
		act(() => writes.deleteComment("T1", "c1"));
		expect(leave()).toBe(true);
		act(() => writes.undoDelete("T1", "c1"));
		expect(leave()).toBe(false);
	});

	it("asks exactly while a refused write is listed, kept or not: until Retry lands or it's dropped", async () => {
		localStorage.clear();
		const statuses = [403, 403, 403, 200];
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				const status = statuses.shift() ?? 200;
				return new Response(
					JSON.stringify(
						status === 200
							? {
									threadId: "T1",
									resolved: false,
									commentCount: 2,
									lastActivityAt: "2026-01-01T00:00:00Z",
									attention: [],
									yourTurn: false,
									viewerCan: { reply: true, resolve: true, unresolve: true },
									comments: { threadId: "T1", comments: [{ id: "c1" }] },
								}
							: { error: "no" },
					),
					{ status },
				);
			}),
		);
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<Guard />
			</QueryClientProvider>,
		);
		client.setQueryData(["overview"], { readId: "r1" });
		client.setQueryData(["comments", "r1", "T1"], {
			threadId: "T1",
			comments: [{ id: "c1" }],
		});
		const writes = threadWritesFor(client);
		act(() => writes.drafts.bind("crb:drafts:o/r#4"));
		expect(leave()).toBe(false);
		// A refused reply: its text is a draft storage keeps, but it's unsettled.
		await act(async () => {
			writes.reply("T1", "Refused");
			await vi.waitFor(() => expect(writes.state().refused).toHaveLength(1));
		});
		expect(writes.drafts.durable()).toBe(true);
		expect(leave()).toBe(true);
		// Retried and refused again: still asks.
		await act(async () => {
			writes.retry("T1", "reply");
			await vi.waitFor(() =>
				expect(writes.state().refused[0]?.retrying).toBeUndefined(),
			);
		});
		expect(leave()).toBe(true);
		// Dropped: nothing asks.
		act(() => writes.drop("T1", "reply"));
		expect(leave()).toBe(false);
		// Refused, then a Retry GitHub takes: asks until it lands.
		await act(async () => {
			writes.reply("T1", "Again");
			await vi.waitFor(() => expect(writes.state().refused).toHaveLength(1));
		});
		expect(leave()).toBe(true);
		await act(async () => {
			writes.retry("T1", "reply");
			await vi.waitFor(() => expect(writes.state().refused).toEqual([]));
		});
		expect(leave()).toBe(false);
	});
});

describe("the sync's notices", () => {
	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	// CAR-147: the Files page read the whole sync state, so a save turning
	// delayed rendered every line of an open file again (and each line's
	// highlight query notified on its own).
	it("a save turning delayed renders only what shows the notice, not the page's readers", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		// Nothing answers: the review read and the write stay out.
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise<Response>(() => {})),
		);
		const renders = { view: 0, unsaved: 0, stale: 0, notice: 0 };
		function View() {
			useReviewView();
			renders.view++;
			return null;
		}
		function Unsaved() {
			useUnsaved();
			renders.unsaved++;
			return null;
		}
		function Stale() {
			useSyncStale();
			renders.stale++;
			return null;
		}
		function Notice() {
			useSyncState();
			renders.notice++;
			return null;
		}
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<View />
				<Unsaved />
				<Stale />
				<Notice />
			</QueryClientProvider>,
		);
		const sync = stateSyncFor(client);
		await act(async () => {
			void sync.apply("r1", "a.ts", [{ key: "k1", state: "reviewed" }]);
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(sync.getState().delayed).toBe(false);
		const before = { ...renders };
		await act(async () => {
			await vi.advanceTimersByTimeAsync(DELAYED_MS);
		});
		expect(sync.getState().delayed).toBe(true);
		// The control: a whole-state reader did render again.
		expect(renders.notice).toBeGreaterThan(before.notice);
		expect(renders.view).toBe(before.view);
		expect(renders.unsaved).toBe(before.unsaved);
		expect(renders.stale).toBe(before.stale);
	});

	it("the page's readers render again with what changed: a new pending change, its stored write, a refusal for staleness", async () => {
		const answers: ((r: Response) => void)[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init?: RequestInit) =>
					new Promise<Response>((resolve) => {
						// Only the writes answer; the review read stays out.
						if (init?.method === "POST") answers.push(resolve);
					}),
			),
		);
		const seen = {
			pending: -1,
			unsaved: false,
			stale: null as { dropped: number } | null,
		};
		function View() {
			seen.pending = useReviewView().pending.size;
			return null;
		}
		function Unsaved() {
			seen.unsaved = useUnsaved();
			return null;
		}
		function Stale() {
			seen.stale = useSyncStale();
			return null;
		}
		const client = new QueryClient();
		render(
			<QueryClientProvider client={client}>
				<View />
				<Unsaved />
				<Stale />
			</QueryClientProvider>,
		);
		const sync = stateSyncFor(client);
		expect(seen).toEqual({ pending: 0, unsaved: false, stale: null });
		const answer = async (response: Response) => {
			await act(async () => {
				await vi.waitFor(() => expect(answers.length).toBe(1));
				answers.shift()?.(response);
				await new Promise((r) => setTimeout(r, 0));
			});
		};

		await act(async () => {
			void sync.apply("r1", "a.ts", [{ key: "k1", state: "reviewed" }]);
		});
		expect(seen).toEqual({ pending: 1, unsaved: true, stale: null });
		await answer(
			new Response(
				JSON.stringify({
					revision: "r1",
					patchset: 1,
					files: [],
					progress: {},
				}),
			),
		);
		expect(seen).toEqual({ pending: 0, unsaved: false, stale: null });

		await act(async () => {
			void sync
				.apply("r1", "a.ts", [{ key: "k2", state: "reviewed" }])
				.catch(() => {});
		});
		expect(seen).toEqual({ pending: 1, unsaved: true, stale: null });
		await answer(
			new Response(JSON.stringify({ error: "moved" }), { status: 409 }),
		);
		expect(seen).toEqual({ pending: 0, unsaved: false, stale: { dropped: 1 } });
	});
});

describe("a stored write and a review read on its way", () => {
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	// CAR-521: a mark's answer cancels the review reads out, so no older
	// read replaces it. An earlier patch set's first read (Ctrl+[ while a
	// mark was saving) was cancelled with nothing to fall back to, and sat
	// on "Loading the diff" for good: it is asked again.
	it("an earlier patch set's first read, cancelled by the write's answer, is asked again and shows", async () => {
		const reads: { url: string; answer: (r: Response) => void }[] = [];
		const writes: ((r: Response) => void)[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(url: string, init?: RequestInit) =>
					new Promise<Response>((resolve) => {
						if (init?.method === "POST") writes.push(resolve);
						else reads.push({ url: String(url), answer: resolve });
					}),
			),
		);
		const view = (revision: string, patchset: number) =>
			new Response(
				JSON.stringify({ revision, patchset, files: [], progress: {} }),
			);
		const seen = { data: undefined as unknown, pending: true };
		function Earlier() {
			const { review } = useReviewView({ kind: "patchset", number: 1 });
			seen.data = review.data;
			seen.pending = review.isPending;
			return null;
		}
		const client = new QueryClient();
		// The session's own review, read before: the write replaces it.
		client.setQueryData(["review"], {
			revision: "r2",
			patchset: 2,
			files: [],
			progress: {},
		});
		const sync = stateSyncFor(client);
		await act(async () => {
			void sync.apply("r2", "a.ts", [{ key: "k1", state: "reviewed" }]);
		});
		await vi.waitFor(() => expect(writes.length).toBe(1));
		render(
			<QueryClientProvider client={client}>
				<Earlier />
			</QueryClientProvider>,
		);
		const earlierReads = () =>
			reads.filter((r) => r.url.includes("patchset=1"));
		await vi.waitFor(() => expect(earlierReads().length).toBe(1));
		// The write lands while PS1's first read is out.
		await act(async () => {
			writes.shift()?.(view("r2", 2));
			await new Promise((r) => setTimeout(r, 0));
		});
		// Its read was cancelled; another one is out, and its answer shows.
		await vi.waitFor(() => expect(earlierReads().length).toBe(2));
		await act(async () => {
			for (const r of earlierReads()) r.answer(view("r1", 1));
			await new Promise((r) => setTimeout(r, 0));
		});
		await vi.waitFor(() => expect(seen.pending).toBe(false));
		expect(seen.data).toMatchObject({ revision: "r1", patchset: 1 });
	});

	// A read again of a patch set already shown (rereadReview after a 409,
	// CAR-489) cancelled the same way is reverted to the old answer, idle:
	// asked again too, so its new answer shows.
	it("a patch set's read again, cancelled by the write's answer, is asked again and its new answer shows", async () => {
		const reads: { url: string; answer: (r: Response) => void }[] = [];
		const writes: ((r: Response) => void)[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(url: string, init?: RequestInit) =>
					new Promise<Response>((resolve) => {
						if (init?.method === "POST") writes.push(resolve);
						else reads.push({ url: String(url), answer: resolve });
					}),
			),
		);
		const view = (revision: string, patchset: number) =>
			new Response(
				JSON.stringify({ revision, patchset, files: [], progress: {} }),
			);
		const seen = { data: undefined as unknown };
		function Earlier() {
			seen.data = useReviewView({ kind: "patchset", number: 1 }).review.data;
			return null;
		}
		const client = new QueryClient();
		client.setQueryData(["review"], {
			revision: "r2",
			patchset: 2,
			files: [],
			progress: {},
		});
		// PS1 shown from an earlier answer (a session since replaced).
		client.setQueryData(["review", "ps", 1], {
			revision: "r1-old",
			patchset: 1,
			files: [],
			progress: {},
		});
		const sync = stateSyncFor(client);
		await act(async () => {
			void sync.apply("r2", "a.ts", [{ key: "k1", state: "reviewed" }]);
		});
		await vi.waitFor(() => expect(writes.length).toBe(1));
		render(
			<QueryClientProvider client={client}>
				<Earlier />
			</QueryClientProvider>,
		);
		const earlierReads = () =>
			reads.filter((r) => r.url.includes("patchset=1"));
		// Its read again is out (stale on mount) when the write lands.
		await vi.waitFor(() => expect(earlierReads().length).toBe(1));
		await act(async () => {
			writes.shift()?.(view("r2", 2));
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(seen.data).toMatchObject({ revision: "r1-old" });
		await vi.waitFor(() => expect(earlierReads().length).toBe(2));
		await act(async () => {
			for (const r of earlierReads()) r.answer(view("r1", 1));
			await new Promise((r) => setTimeout(r, 0));
		});
		await vi.waitFor(() =>
			expect(seen.data).toMatchObject({ revision: "r1", patchset: 1 }),
		);
	});
});
