// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inRouter } from "../../../test/in-router";
import type { ArtifactsResponse } from "../../shared/artifacts";
import type { SessionInfo } from "../../shared/types";
import { ArtifactsPage } from "./ArtifactsPage";
import {
	BASE,
	cluster,
	file,
	HEAD,
	OLD_HEAD,
	progress,
	response,
	shown,
	version,
} from "./fixture";
import { COMPARE_MAX_LINES } from "./lineDiff";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	localStorage.clear();
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

interface Served {
	calls: { url: string; init?: RequestInit }[];
	release: (body: ArtifactsResponse) => void;
}

/**
 * Serves `/api/artifacts` (held until `release` when `held`), the blobs
 * from `blobs` by version id, and records every call.
 */
function serve(
	answer: ArtifactsResponse | "held",
	more: {
		blobs?: Record<string, string>;
		post?: (url: string, init: RequestInit) => Response;
		/** The review's session (default: no patch set yet). */
		session?: SessionInfo;
		/** The since views' answers, by patch set. */
		since?: Record<number, ArtifactsResponse>;
	} = {},
): Served {
	const calls: Served["calls"] = [];
	let release: (body: ArtifactsResponse) => void = () => {};
	const held = new Promise<ArtifactsResponse>((resolve) => {
		release = resolve;
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			if (init?.method === "POST") {
				return more.post?.(url, init) ?? json({ error: "no" }, 500);
			}
			if (url.startsWith("/api/artifacts/") && url.includes("/blob")) {
				const v = new URL(url, "http://x").searchParams.get("version") ?? "";
				const text = more.blobs?.[v];
				return text === undefined
					? json({ error: "No such version" }, 404)
					: new Response(text);
			}
			if (url === "/api/artifacts") {
				return json(answer === "held" ? await held : answer);
			}
			if (url === "/api/session") return json(more.session ?? session([]));
			const since = /^\/api\/artifacts\?since=(\d+)$/.exec(url)?.[1];
			const sinceAnswer = since ? more.since?.[Number(since)] : undefined;
			if (sinceAnswer) return json(sinceAnswer);
			return json({ error: `unexpected ${url}` }, 500);
		}),
	);
	return { calls, release };
}

function renderPage() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			{inRouter(() => (
				<ArtifactsPage />
			))}
		</QueryClientProvider>,
	);
	return client;
}

const oid = (c: string) => c.repeat(40);

/** The review's session with the viewer's patch sets `numbers`. */
function session(numbers: number[]): SessionInfo {
	return {
		pr: { owner: "acme", repo: "widget", number: 7, title: "T", url: "" },
		viewer: "octo",
		snapshotHead: numbers.length ? oid(String(numbers.at(-1))) : oid("a"),
		currentHead: numbers.length ? oid(String(numbers.at(-1))) : oid("a"),
		headMoved: false,
		patchset: numbers.at(-1) ?? null,
		asOf: null,
		pinnedHead: null,
		patchsets: numbers.map((number) => ({
			number,
			head: oid(String(number)),
			mergeBase: oid("0"),
			revision: `r${number}`,
			baseBranch: "main",
			startedAt: Date.parse("2026-12-01T00:00:00Z") + number * 1000,
			since: number === 1 ? null : number - 1,
			shape: number === 1 ? null : ("S1" as const),
			commits: number,
		})),
		lastSeen: null,
		head: null,
	};
}

const v1 = version("01base000000000000000000001", {
	side: "base",
	commit: BASE,
});
const v2 = version("01head000000000000000000002", {
	at: "2026-12-02T10:00:00Z",
});
const v3 = version("01head000000000000000000003", {
	at: "2026-11-30T10:00:00Z",
	commit: OLD_HEAD,
});

/** One Markdown report, before and after, with an older head version. */
function reportAnswer(more: Partial<ArtifactsResponse> = {}) {
	return response({
		files: [
			file(0, "perf/report.md", shown(v1), shown(v2, { versions: [v2, v3] }), [
				cluster("k1"),
			]),
		],
		progress: progress({ total: 3, reviewed: 1 }),
		...more,
	});
}

describe("ArtifactsPage", () => {
	it('shows a skeleton and no "0 artifacts" while loading', async () => {
		const served = serve("held");
		renderPage();
		const page = await screen.findByTestId("artifacts-page");
		expect(page.getAttribute("aria-busy")).toBe("true");
		expect(
			screen.getByRole("status", { name: "Loading artifacts" }),
		).toBeTruthy();
		// The bar spins where its counts go, never 0.
		expect(
			screen
				.getByRole("progressbar", { name: "Review progress" })
				.getAttribute("aria-busy"),
		).toBe("true");
		expect(page.textContent).not.toMatch(/\b0\b|no artifacts/i);
		await act(async () => served.release(reportAnswer()));
		expect(await screen.findByText("perf/report.md")).toBeTruthy();
		expect(page.getAttribute("aria-busy")).toBeNull();
	});

	it("shows the empty state only once the answer says empty", async () => {
		serve(response());
		renderPage();
		expect(await screen.findByText("No artifacts yet")).toBeTruthy();
	});

	it("shows an error distinct from empty", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => json({ error: "Could not read artifacts" }, 500)),
		);
		renderPage();
		expect((await screen.findByRole("alert")).textContent).toContain(
			"Could not read artifacts",
		);
		expect(screen.queryByText("No artifacts yet")).toBeNull();
	});

	it("renders before | after per path", async () => {
		serve(reportAnswer());
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		expect(within(row).getByText("perf/report.md")).toBeTruthy();
		const before = within(row).getByTestId("artifact-before");
		const after = within(row).getByTestId("artifact-after");
		expect(before.textContent).toContain(BASE.slice(0, 7));
		expect(after.textContent).toContain(HEAD.slice(0, 7));
		// The shown pair's lines, removed and added.
		expect(within(row).getByText("p95: 120ms")).toBeTruthy();
		expect(within(row).getByText("p99: 140ms")).toBeTruthy();
	});

	it("shows an image's two sides by version id", async () => {
		const b = version("01img0000000000000000000001", {
			side: "base",
			commit: BASE,
			path: "shot.png",
			mediaType: "image/png",
		});
		const a = version("01img0000000000000000000002", {
			path: "shot.png",
			mediaType: "image/png",
		});
		serve(
			response({
				files: [
					file(0, "shot.png", shown(b), shown(a), [
						cluster("img", {
							kind: "file",
							label: "Binary file changed",
							oldStart: 0,
							oldCount: 0,
							newStart: 0,
							newCount: 0,
							removed: [],
							added: [],
							lines: 0,
						}),
					]),
				],
			}),
		);
		renderPage();
		const before = await screen.findByAltText("Before");
		const after = screen.getByAltText("After");
		expect(before.getAttribute("src")).toBe(
			`/api/artifacts/0/blob?side=before&version=${b.id}`,
		);
		expect(after.getAttribute("src")).toBe(
			`/api/artifacts/0/blob?side=after&version=${a.id}`,
		);
	});

	it("reads a one-sided path as added", async () => {
		serve(
			response({
				files: [file(0, "notes.txt", null, shown(v2), [cluster("k")])],
			}),
		);
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		expect(within(row).getByLabelText("Added")).toBeTruthy();
	});

	it('shows "Possibly outdated" with the origin patch set', async () => {
		serve(
			reportAnswer({
				files: [
					file(
						0,
						"perf/report.md",
						shown(v1),
						shown(v3, { outdated: { fromCommit: OLD_HEAD, patchset: 2 } }),
						[cluster("k1")],
					),
				],
			}),
		);
		renderPage();
		const badge = await screen.findByTestId("artifact-outdated");
		expect(badge.textContent).toContain("Possibly outdated");
		expect(badge.textContent).toContain("PS 2");
		expect(badge.textContent).toContain("abc1234");
	});

	it("shows the origin commit alone when no patch set number is known", async () => {
		serve(
			reportAnswer({
				files: [
					file(
						0,
						"perf/report.md",
						shown(v1),
						shown(v3, {
							outdated: { fromCommit: OLD_HEAD, patchset: null },
						}),
						[cluster("k1")],
					),
				],
			}),
		);
		renderPage();
		const badge = await screen.findByTestId("artifact-outdated");
		expect(badge.textContent).toContain("Possibly outdated");
		expect(badge.textContent).toContain("abc1234");
		expect(badge.textContent).not.toMatch(/PS|null/);
	});

	it("version picker diffs any two versions", async () => {
		const served = serve(reportAnswer(), {
			blobs: {
				[v2.id]: "p95: 80ms\np99: 140ms\n",
				[v3.id]: "p95: 95ms\np99: 140ms\n",
			},
		});
		const user = userEvent.setup();
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		// Two head versions against each other: what changed between them.
		await user.selectOptions(within(row).getByLabelText("From"), v3.id);
		await user.selectOptions(within(row).getByLabelText("To"), v2.id);
		const compare = await within(row).findByTestId("artifact-compare");
		expect(await within(compare).findByText("p95: 95ms")).toBeTruthy();
		expect(within(compare).getByText("p95: 80ms")).toBeTruthy();
		const urls = served.calls.map((c) => c.url);
		expect(urls).toContain(`/api/artifacts/0/blob?side=after&version=${v3.id}`);
		expect(urls).toContain(`/api/artifacts/0/blob?side=after&version=${v2.id}`);
		// Back to the shown pair: its markable lines again.
		await user.click(within(row).getByRole("button", { name: "Shown pair" }));
		expect(within(row).queryByTestId("artifact-compare")).toBeNull();
		expect(
			within(row).getByRole("checkbox", { name: "Mark cluster reviewed" }),
		).toBeTruthy();
	});

	it('shows "no threads yet"', async () => {
		serve(reportAnswer());
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		expect(within(row).getByLabelText("No threads yet")).toBeTruthy();
	});

	describe("the since view (principle 9)", () => {
		const old = version("01head000000000000000000009", {
			commit: oid("1"),
			at: "2026-11-30T10:00:00Z",
		});
		const now = version("01head000000000000000000008", { commit: oid("2") });
		const baseV = version("01base000000000000000000007", {
			side: "base",
			commit: oid("0"),
		});
		/** Since patch set 1: the head side changed, the base side didn't. */
		const sinceAnswer = () =>
			response({
				since: 1,
				revision: "since1",
				files: [
					file(0, "perf/report.md", shown(baseV), shown(baseV), [], {
						row: null,
						since: {
							from: 1,
							side: "base",
							old: shown(baseV),
							new: shown(baseV),
							unchanged: true,
						},
					}),
					file(
						1,
						"perf/report.md",
						shown(old),
						shown(now, {
							outdated: { fromCommit: oid("1"), patchset: 1 },
						}),
						[cluster("s1")],
						{
							row: null,
							since: {
								from: 1,
								side: "head",
								old: shown(old),
								new: shown(now, {
									outdated: { fromCommit: oid("1"), patchset: 1 },
									versions: [now, old],
								}),
								unchanged: false,
							},
						},
					),
				],
				progress: progress({ total: 3, reviewed: 0 }),
			});

		it("the tab's since toggle shows the same controls as Files, on the previous patch set by default", async () => {
			const served = serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
			});
			renderPage();
			const rail = await screen.findByRole("group", { name: "Patch sets" });
			// Files' rail: the branch and every patch set, its two markers.
			expect(within(rail).getByTestId("ps-node-branch")).toBeTruthy();
			expect(
				within(within(rail).getByTestId("ps-node-ps1")).getByRole("button", {
					name: "comparison base",
				}),
			).toBeTruthy();
			expect(
				within(within(rail).getByTestId("ps-node-ps2")).getByRole("button", {
					name: "comparison target",
				}),
			).toBeTruthy();
			expect(screen.queryByLabelText("No since view yet")).toBeNull();
			await screen.findAllByTestId("artifact-row");
			expect(served.calls.map((c) => c.url)).toContain(
				"/api/artifacts?since=1",
			);
			expect(served.calls.map((c) => c.url)).not.toContain("/api/artifacts");
		});

		it("the graph's connectors never show Files' to-read counts here, nor ask the engine", async () => {
			const served = serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
			});
			const user = userEvent.setup();
			renderPage();
			await screen.findAllByTestId("artifact-row");
			const connector = screen.getByTestId("ps-conn-ps2");
			await user.hover(connector);
			const card = await screen.findByText("PS1 → PS2");
			const text = card.parentElement?.textContent ?? "";
			expect(text).not.toMatch(/to read|nothing new|Couldn't compute/);
			expect(
				within(card.parentElement as HTMLElement).queryByRole("status"),
			).toBeNull();
			expect(served.calls.some((c) => c.url.startsWith("/api/rereview"))).toBe(
				false,
			);
		});

		it("the comparison base on the branch shows the full view; the target stays put", async () => {
			const served = serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
			});
			const user = userEvent.setup();
			renderPage();
			await screen.findAllByTestId("artifact-row");
			// The target can't move here: the tab follows the review's snapshot.
			await user.click(screen.getByTestId("ps-dot-ps1"));
			const card = await screen.findByRole("dialog", { name: /details/ });
			expect(
				within(card)
					.getByRole("button", { name: "Comparison Target" })
					.getAttribute("aria-disabled"),
			).not.toBeNull();
			await user.keyboard("{Escape}");
			await user.click(screen.getByTestId("ps-dot-branch"));
			await user.click(
				within(
					await screen.findByRole("dialog", { name: /details/ }),
				).getByRole("button", { name: "Comparison Base" }),
			);
			await waitFor(() =>
				expect(served.calls.map((c) => c.url)).toContain("/api/artifacts"),
			);
			// The full view's rows: the base's before, the head's after.
			expect(await screen.findByText("p95: 120ms")).toBeTruthy();
		});

		it("a side unchanged since reads as unchanged, listed, nothing to mark; a changed one diffs old head against new", async () => {
			serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
			});
			renderPage();
			const rows = await screen.findAllByTestId("artifact-row");
			expect(rows).toHaveLength(2);
			const [unchanged, changed] = rows as [HTMLElement, HTMLElement];
			expect(
				within(unchanged).getByLabelText("Unchanged since PS 1"),
			).toBeTruthy();
			expect(within(unchanged).getByLabelText("Base side")).toBeTruthy();
			expect(within(unchanged).queryByRole("checkbox")).toBeNull();
			expect(within(changed).getByLabelText("Head side")).toBeTruthy();
			expect(within(changed).getByLabelText("Changed")).toBeTruthy();
			// Its two ends: patch set 1's version, and now's (carried: badged).
			expect(
				within(changed).getByTestId("artifact-before").textContent,
			).toContain("PS 1");
			expect(
				within(within(changed).getByTestId("artifact-after")).getByTestId(
					"artifact-outdated",
				),
			).toBeTruthy();
			expect(
				within(changed).getByRole("checkbox", {
					name: "Mark cluster reviewed",
				}),
			).toBeTruthy();
			// The bar is the since view's own.
			expect(
				screen
					.getByRole("progressbar", { name: "Review progress" })
					.getAttribute("aria-valuetext"),
			).toContain("0 / 3 lines reviewed");
		});

		it("a since view with nothing changed reads 'Nothing to read', never 100%", async () => {
			const answer = sinceAnswer();
			answer.files = answer.files.slice(0, 1);
			answer.progress = {
				clusters: { total: 0, reviewed: 0, crossedOff: 0 },
				lines: { total: 0, reviewed: 0, crossedOff: 0 },
				files: { total: 1, reviewed: 0, crossedOff: 0, done: 0 },
			};
			serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: answer },
			});
			renderPage();
			await screen.findByTestId("artifact-row");
			const bar = screen.getByRole("progressbar", { name: "Review progress" });
			expect(bar.getAttribute("aria-valuetext")).toBe("Nothing to read");
			expect(screen.queryByText("No artifacts yet")).toBeNull();
		});

		it("a since mark posts with since=1 and the since view's revision", async () => {
			const served = serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
				post: () => json(sinceAnswer()),
			});
			const user = userEvent.setup();
			renderPage();
			await user.click(
				await screen.findByRole("checkbox", { name: "Mark cluster reviewed" }),
			);
			await waitFor(() =>
				expect(served.calls.some((c) => c.init?.method === "POST")).toBe(true),
			);
			const post = served.calls.find((c) => c.init?.method === "POST");
			expect(post?.url).toBe("/api/artifacts/states?since=1");
			expect(JSON.parse(String(post?.init?.body))).toEqual({
				revision: "since1",
				changes: [{ key: "s1", state: "reviewed" }],
			});
		});
	});

	it("progress bar counts artifact lines only", async () => {
		const served = serve(reportAnswer());
		renderPage();
		await screen.findByTestId("artifact-row");
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar.getAttribute("aria-valuetext")).toContain(
			"1 / 3 lines reviewed",
		);
		// Never the Files tab's numbers: the review isn't even asked.
		expect(served.calls.some((c) => c.url.startsWith("/api/review"))).toBe(
			false,
		);
	});

	it('unshared versions read "not shared"', async () => {
		serve(reportAnswer());
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		expect(
			within(within(row).getByTestId("artifact-after")).getByLabelText(
				"Not shared",
			),
		).toBeTruthy();
		const options = within(within(row).getByLabelText("To")).getAllByRole(
			"option",
		);
		expect(
			options.filter((o) => o.textContent?.includes("not shared")).length,
		).toBeGreaterThan(0);
	});

	it('lists versions on commits the review never saw under "Other commits"', async () => {
		const stray = version("01stray00000000000000000009", {
			commit: "f00dfeed".padEnd(40, "0"),
			attacher: "ai",
			agent: "fake-acp",
		});
		serve(
			reportAnswer({
				files: [
					file(0, "perf/report.md", shown(v1), shown(v2), [cluster("k1")]),
					file(1, "perf/report.md", null, null, [cluster("k9")], {
						after: stray,
						key: `-..${stray.id}/perf/report.md`,
						row: null,
						unplaced: true,
					}),
				],
				unplaced: [stray],
			}),
		);
		renderPage();
		const group = await screen.findByRole("region", { name: "Other commits" });
		expect(group.textContent).toContain("f00dfee");
		expect(
			within(group).getByLabelText("Attached by dana's agent (fake-acp)"),
		).toBeTruthy();
		// Markable like any other artifact line.
		expect(
			within(group).getByRole("checkbox", { name: "Mark cluster reviewed" }),
		).toBeTruthy();
	});

	it("marks a cluster through the artifacts route, never the review's", async () => {
		const marked = reportAnswer({
			progress: progress({ total: 3, reviewed: 3 }),
		});
		const firstFile = marked.files[0];
		if (firstFile) {
			marked.files[0] = {
				...firstFile,
				clusters: [cluster("k1", { state: "reviewed" })],
			};
		}
		const served = serve(reportAnswer(), {
			post: () => json(marked),
		});
		const user = userEvent.setup();
		renderPage();
		const box = await screen.findByRole("checkbox", {
			name: "Mark cluster reviewed",
		});
		await user.click(box);
		await waitFor(() =>
			expect(
				(
					screen.getByRole("checkbox", {
						name: "Mark cluster reviewed",
					}) as HTMLInputElement
				).checked,
			).toBe(true),
		);
		const post = served.calls.find((c) => c.init?.method === "POST");
		expect(post?.url).toBe("/api/artifacts/states");
		expect(JSON.parse(String(post?.init?.body))).toEqual({
			revision: "rev1",
			changes: [{ key: "k1", state: "reviewed" }],
		});
	});

	describe("a carried mark: Inconclusive review (owner, 2026-12-07)", () => {
		/** The report with its one cluster carried, wholly or `lines` of it. */
		const carriedAnswer = (more: Partial<ArtifactsResponse> = {}) => {
			const answer = reportAnswer({
				progress: progress({ total: 3, reviewed: 0 }),
				inconclusive: { lines: 3, clusters: 1, files: 1 },
				...more,
			});
			const first = answer.files[0];
			if (first) {
				answer.files[0] = {
					...first,
					clusters: [cluster("k1", { inconclusiveLines: [[0, 3]] })],
				};
			}
			return answer;
		};

		it("reads yellow and unticked, its lines marked, and counted apart from reviewed", async () => {
			serve(carriedAnswer());
			renderPage();
			const row = await screen.findByTestId("artifact-row");
			const flag = within(row).getByRole("button", {
				name: "Inconclusive review",
			});
			expect(flag.className).toContain("text-warn");
			expect(
				(
					within(row).getByRole("checkbox", {
						name: "Mark cluster reviewed",
					}) as HTMLInputElement
				).checked,
			).toBe(false);
			const box = within(row).getByTestId("artifact-cluster");
			expect(box.getAttribute("data-state")).toBe("unreviewed");
			expect(box.getAttribute("data-inconclusive")).toBe("true");
			expect(box.querySelectorAll("tr[data-inconclusive]").length).toBe(3);
			// The bar: 0 reviewed, and the inconclusive lines on their own.
			const bar = screen.getByRole("progressbar", { name: "Review progress" });
			expect(bar.getAttribute("aria-valuetext")).toContain("0 / 3");
			const count = screen.getByRole("img", {
				name: "Inconclusive review: 3 lines",
			});
			expect(count.className).toContain("text-warn");
			expect(count.textContent).toBe("3");
		});

		it("counts in the unit picked", async () => {
			serve(carriedAnswer());
			const user = userEvent.setup();
			renderPage();
			await screen.findByTestId("artifact-row");
			await user.click(screen.getByRole("radio", { name: "Clusters" }));
			expect(
				screen.getByRole("img", { name: "Inconclusive review: 1 cluster" }),
			).toBeTruthy();
		});

		it("shows no count when nothing is inconclusive", async () => {
			serve(reportAnswer());
			renderPage();
			await screen.findByTestId("artifact-row");
			expect(
				screen.queryByRole("img", { name: /^Inconclusive review/ }),
			).toBeNull();
			expect(
				screen.queryByRole("button", { name: "Inconclusive review" }),
			).toBeNull();
		});

		it("one click on it marks the cluster reviewed again, as the tick does", async () => {
			const marked = reportAnswer({
				progress: progress({ total: 3, reviewed: 3 }),
			});
			const firstFile = marked.files[0];
			if (firstFile) {
				marked.files[0] = {
					...firstFile,
					clusters: [cluster("k1", { state: "reviewed" })],
				};
			}
			const served = serve(carriedAnswer(), { post: () => json(marked) });
			const user = userEvent.setup();
			renderPage();
			await user.click(
				await screen.findByRole("button", { name: "Inconclusive review" }),
			);
			await waitFor(() =>
				expect(
					screen.queryByRole("button", { name: "Inconclusive review" }),
				).toBeNull(),
			);
			expect(
				(
					screen.getByRole("checkbox", {
						name: "Mark cluster reviewed",
					}) as HTMLInputElement
				).checked,
			).toBe(true);
			const post = served.calls.find((c) => c.init?.method === "POST");
			expect(JSON.parse(String(post?.init?.body))).toEqual({
				revision: "rev1",
				changes: [{ key: "k1", state: "reviewed" }],
			});
		});

		it("the tick on an inconclusive cluster marks it reviewed", async () => {
			const served = serve(carriedAnswer(), {
				post: () => json(carriedAnswer()),
			});
			const user = userEvent.setup();
			renderPage();
			await user.click(
				await screen.findByRole("checkbox", { name: "Mark cluster reviewed" }),
			);
			await waitFor(() =>
				expect(
					served.calls.find((c) => c.init?.method === "POST"),
				).toBeTruthy(),
			);
			const post = served.calls.find((c) => c.init?.method === "POST");
			expect(JSON.parse(String(post?.init?.body)).changes).toEqual([
				{ key: "k1", state: "reviewed" },
			]);
		});

		it("is locked when not writable", async () => {
			serve(carriedAnswer({ writable: false }));
			renderPage();
			const flag = await screen.findByRole("button", {
				name: "Inconclusive review",
			});
			expect((flag as HTMLButtonElement).disabled).toBe(true);
		});
	});

	it("reads, and offers no upload or marks, when not writable", async () => {
		serve(reportAnswer({ writable: false }));
		renderPage();
		await screen.findByTestId("artifact-row");
		expect(screen.queryByRole("button", { name: "Attach a file" })).toBeNull();
		expect(
			(
				screen.getByRole("checkbox", {
					name: "Mark cluster reviewed",
				}) as HTMLInputElement
			).disabled,
		).toBe(true);
	});

	it("shows an attached path as text, never as HTML", async () => {
		const path = '<img src=x onerror="alert(1)">.md';
		serve(
			response({
				files: [
					file(
						0,
						path,
						null,
						shown(version("01x0000000000000000000000x", { path })),
						[cluster("k")],
					),
				],
			}),
		);
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		expect(within(row).getByText(path)).toBeTruthy();
		expect(row.querySelector("img[onerror]")).toBeNull();
	});

	it("renders a hostile Markdown version sanitized: no handlers, scripts, javascript: links or remote images", async () => {
		const hostile = [
			"# Report",
			"",
			'<img src=x onerror="window.__pwned=1">',
			"",
			"<script>window.__pwned=2</script>",
			"",
			"[click](javascript:window.__pwned=3)",
			"",
			'<a href="javascript:window.__pwned=4">raw</a>',
			"",
			"![remote](https://evil.example/track.png)",
			"",
			'<img src="https://evil.example/raw.png">',
			"",
			"safe text",
			"",
		].join("\n");
		const served = serve(reportAnswer(), {
			blobs: { [v1.id]: "# Before\n", [v2.id]: hostile },
		});
		const user = userEvent.setup();
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		await user.click(within(row).getByRole("button", { name: "Rendered" }));
		await waitFor(() => expect(row.textContent).toContain("safe text"));
		expect(row.querySelector("[onerror]")).toBeNull();
		expect(row.querySelector("script")).toBeNull();
		for (const a of row.querySelectorAll("a")) {
			expect(a.getAttribute("href") ?? "").not.toMatch(/^\s*javascript:/i);
		}
		for (const img of row.querySelectorAll("img")) {
			expect(img.getAttribute("src") ?? "").not.toMatch(/evil|^x$/);
		}
		// A remote image is at most named (a placeholder), never loaded.
		expect(
			row.querySelector(
				'[src*="evil"], [srcset*="evil"], [href*="evil"], [style*="evil"], [poster*="evil"]',
			),
		).toBeNull();
		expect((window as { __pwned?: number }).__pwned).toBeUndefined();
		// Nothing but the app's own routes was asked for.
		expect(served.calls.filter((c) => !c.url.startsWith("/api/"))).toEqual([]);
	});

	it("names who attached each version: the reviewer, or their agent", async () => {
		const mine = version("01mine00000000000000000001", {
			side: "base",
			commit: BASE,
			reviewer: "octo",
		});
		const agents = version("01agnt00000000000000000002", {
			attacher: "ai",
			agent: "fake-acp",
			reviewer: "dana",
		});
		serve(
			response({
				files: [
					file(0, "perf/report.md", shown(mine), shown(agents), [
						cluster("k1"),
					]),
				],
			}),
		);
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		expect(
			within(within(row).getByTestId("artifact-before")).getByLabelText(
				"Attached by octo",
			),
		).toBeTruthy();
		expect(
			within(within(row).getByTestId("artifact-after")).getByLabelText(
				"Attached by dana's agent (fake-acp)",
			),
		).toBeTruthy();
		// The picker's options name them too.
		const options = within(within(row).getByLabelText("To"))
			.getAllByRole("option")
			.map((o) => o.textContent ?? "");
		expect(options.some((o) => o.includes("dana's agent (fake-acp)"))).toBe(
			true,
		);
		expect(options.some((o) => o.includes("octo"))).toBe(true);
	});

	it.each([
		[500, "Could not save"],
		[409, "The artifacts changed: reloaded"],
	])(
		"a refused mark (%i) never reads reviewed: rolled back, read again, said",
		async (status, message) => {
			const served = serve(reportAnswer(), {
				post: () => json({ error: "Could not save" }, status),
			});
			const user = userEvent.setup();
			renderPage();
			const box = (await screen.findByRole("checkbox", {
				name: "Mark cluster reviewed",
			})) as HTMLInputElement;
			await user.click(box);
			expect((await screen.findByRole("alert")).textContent).toContain(message);
			await waitFor(() =>
				expect(
					(
						screen.getByRole("checkbox", {
							name: "Mark cluster reviewed",
						}) as HTMLInputElement
					).checked,
				).toBe(false),
			);
			// Read again from the server after the refusal.
			await waitFor(() =>
				expect(
					served.calls.filter(
						(c) => c.url === "/api/artifacts" && !c.init?.method,
					).length,
				).toBeGreaterThanOrEqual(2),
			);
		},
	);

	it("a comparison folds long unchanged runs, and unfolds them on demand", async () => {
		const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
		const changed = [...lines];
		changed[29] = "line 30 changed";
		serve(reportAnswer(), {
			blobs: {
				[v3.id]: `${lines.join("\n")}\n`,
				[v2.id]: `${changed.join("\n")}\n`,
			},
		});
		const user = userEvent.setup();
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		await user.selectOptions(within(row).getByLabelText("From"), v3.id);
		const compare = await within(row).findByTestId("artifact-compare");
		expect(await within(compare).findByText("line 30 changed")).toBeTruthy();
		// A few lines of context, never the whole file.
		expect(within(compare).getByText("line 27")).toBeTruthy();
		expect(within(compare).queryByText("line 5")).toBeNull();
		expect(within(compare).queryByText("line 55")).toBeNull();
		await user.click(
			within(compare).getByRole("button", {
				name: "Show 26 unchanged lines",
			}),
		);
		expect(within(compare).getByText("line 5")).toBeTruthy();
	});

	it("a comparison over the line limit says so instead of diffing", async () => {
		const big = `${Array.from({ length: COMPARE_MAX_LINES + 1 }, (_, i) => `l${i}`).join("\n")}\n`;
		serve(reportAnswer(), {
			blobs: { [v3.id]: big, [v2.id]: "short\n" },
		});
		const user = userEvent.setup();
		renderPage();
		const row = await screen.findByTestId("artifact-row");
		await user.selectOptions(within(row).getByLabelText("From"), v3.id);
		const compare = await within(row).findByTestId("artifact-compare");
		expect(
			await within(compare).findByText("Too long to compare"),
		).toBeTruthy();
		expect(within(compare).queryByText("short")).toBeNull();
	});
});
