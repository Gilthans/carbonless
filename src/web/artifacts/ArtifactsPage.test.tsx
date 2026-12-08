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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inRouter } from "../../../test/in-router";
import type { ArtifactsResponse } from "../../shared/artifacts";
import type {
	ClusterView,
	DiffLine,
	DisplayHunk,
	FileHunks,
	SessionInfo,
} from "../../shared/types";
import { findState } from "../files/find/findState";
import { ignoreWhitespace, sideBySide } from "../viewSettings";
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

vi.mock("../files/highlight", () => ({
	languageFor: () => null,
	highlightLine: async () => [],
}));

beforeEach(() => {
	findState.reset();
	// jsdom has no layout: every element is 40px tall.
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	localStorage.clear();
	sideBySide.set(false);
	ignoreWhitespace.set(false);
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

/** A cluster's display hunk: its removed lines, then its added ones. */
function hunkOf(c: ClusterView): DisplayHunk {
	const lines: DiffLine[] = [
		...c.removed.map((text, i) => ({
			kind: "del" as const,
			oldNo: c.oldStart + i,
			text,
			clusterKey: c.key,
		})),
		...c.added.map((text, i) => ({
			kind: "add" as const,
			newNo: c.newStart + i,
			text,
			clusterKey: c.key,
		})),
	];
	return {
		oldStart: c.oldStart,
		oldCount: c.oldCount,
		newStart: c.newStart,
		newCount: c.newCount,
		lines,
	};
}

/** A file's hunks, from its clusters (an image's: none). */
function hunksOf(answer: ArtifactsResponse, index: number): FileHunks {
	const f = answer.files.find((x) => x.index === index);
	const text = (f?.clusters ?? []).filter((c) => c.kind === "lines");
	return {
		hunks: text.map(hunkOf),
		newLineCount: Math.max(0, ...text.map((c) => c.newStart + c.newCount - 1)),
	};
}

/**
 * Serves `/api/artifacts` (held until `release` when `held`), the Files
 * routes by the answers' revisions (hunks, context, blobs), the picker's
 * versions from `blobs` by version id, and records every call.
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
	let full: ArtifactsResponse | undefined =
		answer === "held" ? undefined : answer;
	const held = new Promise<ArtifactsResponse>((resolve) => {
		release = (body) => {
			full = body;
			resolve(body);
		};
	});
	const byRevision = (revision: string | null) =>
		[full, ...Object.values(more.since ?? {})].find(
			(a) => a?.revision === revision,
		);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, init });
			const u = new URL(url, "http://x");
			if (init?.method === "POST") {
				return more.post?.(url, init) ?? json({ error: "no" }, 500);
			}
			if (u.pathname.startsWith("/api/artifacts/") && url.includes("/blob")) {
				const text = more.blobs?.[u.searchParams.get("version") ?? ""];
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
			const files = /^\/api\/files\/(\d+)\/(hunks|blob|context)$/.exec(
				u.pathname,
			);
			const of = byRevision(u.searchParams.get("revision"));
			if (files && of) {
				const index = Number(files[1]);
				if (files[2] === "hunks") return json(hunksOf(of, index));
				if (files[2] === "context") return json([]);
				const f = of.files.find((x) => x.index === index)?.artifact;
				const v = u.searchParams.get("side") === "old" ? f?.before : f?.after;
				const text = v ? more.blobs?.[v.id] : undefined;
				return text === undefined
					? json({ error: "none" }, 404)
					: new Response(text);
			}
			if (u.pathname === "/api/files/hunks" && of) {
				const indexes = (u.searchParams.get("indexes") ?? "")
					.split(",")
					.map(Number);
				return json({
					files: indexes.map((index) => ({ index, hunks: hunksOf(of, index) })),
				});
			}
			return json({ error: `unexpected ${url}` }, 404);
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

/** File `path`'s section on the page. */
const section = (path: string) => screen.findByRole("region", { name: path });

/** Opens file `path` (Files opens one at a time) and returns its section. */
async function openFile(
	user: ReturnType<typeof userEvent.setup>,
	path: string,
	nth = 0,
) {
	await section(path).catch(() => null);
	const el = screen.getAllByRole("region", { name: path })[nth] as HTMLElement;
	const expand = within(el).queryByRole("button", { name: "Expand file" });
	if (expand) await user.click(expand);
	return el;
}

/** Waits for `text` in `el` (a diff line's text is split by its highlights). */
const shows = (el: HTMLElement, text: string) =>
	waitFor(() => expect(el.textContent).toContain(text));

const markBox = (el: HTMLElement) =>
	within(el).findByRole("checkbox", { name: "Mark cluster reviewed" });

describe("ArtifactsPage", () => {
	it('shows a spinner and no "0" or empty state while loading', async () => {
		const served = serve("held");
		renderPage();
		expect(
			await screen.findByRole("status", { name: "Loading artifacts" }),
		).toBeTruthy();
		const page = screen.getByTestId("artifacts-page");
		expect(page.textContent).not.toMatch(/\b0\b|no artifacts/i);
		expect(
			screen.queryByRole("progressbar", { name: "Review progress" }),
		).toBeNull();
		await act(async () => served.release(reportAnswer()));
		expect(await section("perf/report.md")).toBeTruthy();
		expect(
			screen.queryByRole("status", { name: "Loading artifacts" }),
		).toBeNull();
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

	it("is Files changed's page: the tree lists the readable paths, Other commits/<commit>/ for the unplaced", async () => {
		const stray = version("01stray00000000000000000009", {
			commit: "f00dfeed".padEnd(40, "0"),
		});
		const other = file(1, "Other commits/f00dfee/perf/report.md", null, null, [
			cluster("k9"),
		]);
		serve(
			reportAnswer({
				files: [
					file(0, "perf/report.md", shown(v1), shown(v2), [cluster("k1")]),
					{
						...other,
						artifact: {
							...other.artifact,
							path: "perf/report.md",
							after: stray,
							key: `-..${stray.id}/perf/report.md`,
							row: null,
							unplaced: true,
						},
					},
				],
				unplaced: [stray],
			}),
		);
		renderPage();
		const tree = await screen.findByTestId("file-tree");
		const names = within(tree)
			.getAllByTestId("tree-name")
			.map((n) => n.textContent);
		expect(names).toContain("report.md");
		expect(tree.textContent).toContain("Other commits");
		expect(tree.textContent).toContain("f00dfee");
		// The pair key stays internal: never shown.
		expect(screen.getByTestId("artifacts-page").textContent).not.toContain(
			"..",
		);
	});

	it("an open file shows the shown pair's lines, and no before/after banner", async () => {
		serve(reportAnswer());
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "perf/report.md");
		// A file, present or not on a side (owner, 2026-12-08): no row
		// naming each side's commit, attacher and time.
		const extra = within(el).getByTestId("file-extra");
		expect(extra.textContent).not.toMatch(/before|after/i);
		expect(extra.textContent).not.toContain(BASE.slice(0, 7));
		expect(extra.textContent).not.toContain(HEAD.slice(0, 7));
		await shows(el, "p95: 120ms");
		await shows(el, "p99: 140ms");
	});

	it("follows Side by side, as Files changed does", async () => {
		serve(reportAnswer());
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "perf/report.md");
		await shows(el, "p95: 120ms");
		expect(el.querySelector("[data-view='side-by-side']")).toBeNull();
		act(() => sideBySide.set(true));
		await waitFor(() =>
			expect(el.querySelector("[data-view='side-by-side']")).not.toBeNull(),
		);
	});

	it("draws an image with Files' image renderer, by the tab's revision", async () => {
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
		const image = file(0, "shot.png", shown(b), shown(a), [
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
		]);
		serve(response({ files: [{ ...image, binary: true }] }));
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "shot.png");
		const after = await within(el).findByAltText("After");
		expect(after.getAttribute("src")).toContain("/api/files/0/blob?");
		expect(after.getAttribute("src")).toContain("revision=rev1");
	});

	it("reads a one-sided path as added", async () => {
		serve(
			response({
				files: [file(0, "notes.txt", null, shown(v2), [cluster("k")])],
			}),
		);
		renderPage();
		const el = await section("notes.txt");
		expect(within(el).getByLabelText("Added")).toBeTruthy();
		// One version a side: nothing to pick.
		expect(
			within(el).queryByRole("button", { name: "Compare versions" }),
		).toBeNull();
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
		const label = badge.getAttribute("aria-label") ?? "";
		expect(label).toMatch(/^Possibly outdated/);
		expect(label).toContain("PS 2");
		expect(label).toContain("abc1234");
		expect(badge.getAttribute("data-side")).toBe("head");
		expect(badge.className).toContain("text-warn");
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
		const label = badge.getAttribute("aria-label") ?? "";
		expect(label).toContain("abc1234");
		expect(label).not.toMatch(/PS|null/);
	});

	it("version picker diffs any two versions, read-only, and goes back to the shown pair", async () => {
		const served = serve(reportAnswer(), {
			blobs: {
				[v2.id]: "p95: 80ms\np99: 140ms\n",
				[v3.id]: "p95: 95ms\np99: 140ms\n",
			},
		});
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "perf/report.md");
		// One button, never a permanent row: the pickers open from it.
		expect(within(el).queryByLabelText("From")).toBeNull();
		const button = within(el).getByRole("button", { name: "Compare versions" });
		expect(button.className).toContain("h-10 w-10");
		await user.click(button);
		await user.selectOptions(within(el).getByLabelText("From"), v3.id);
		await user.selectOptions(within(el).getByLabelText("To"), v2.id);
		const compare = await within(el).findByTestId("artifact-compare");
		expect(await within(compare).findByText("p95: 95ms")).toBeTruthy();
		expect(within(compare).getByText("p95: 80ms")).toBeTruthy();
		expect(within(compare).queryByRole("checkbox")).toBeNull();
		const urls = served.calls.map((c) => c.url);
		expect(urls).toContain(`/api/artifacts/0/blob?side=after&version=${v3.id}`);
		await user.click(within(el).getByRole("button", { name: "Shown pair" }));
		expect(within(el).queryByTestId("artifact-compare")).toBeNull();
		expect(await markBox(el)).toBeTruthy();
	});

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
		const el = await openFile(user, "perf/report.md");
		await user.click(
			within(el).getByRole("button", { name: "Compare versions" }),
		);
		await user.selectOptions(within(el).getByLabelText("From"), v3.id);
		const compare = await within(el).findByTestId("artifact-compare");
		expect(await within(compare).findByText("line 30 changed")).toBeTruthy();
		expect(within(compare).getByText("line 27")).toBeTruthy();
		expect(within(compare).queryByText("line 5")).toBeNull();
		await user.click(
			within(compare).getByRole("button", { name: "Show 26 unchanged lines" }),
		);
		expect(within(compare).getByText("line 5")).toBeTruthy();
	});

	it("a comparison over the line limit says so instead of diffing", async () => {
		const big = `${Array.from({ length: COMPARE_MAX_LINES + 1 }, (_, i) => `l${i}`).join("\n")}\n`;
		serve(reportAnswer(), { blobs: { [v3.id]: big, [v2.id]: "short\n" } });
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "perf/report.md");
		await user.click(
			within(el).getByRole("button", { name: "Compare versions" }),
		);
		await user.selectOptions(within(el).getByLabelText("From"), v3.id);
		const compare = await within(el).findByTestId("artifact-compare");
		expect(
			await within(compare).findByText("Too long to compare"),
		).toBeTruthy();
	});

	describe("no threads (a hard off-switch)", () => {
		it("offers no Comment, Ask agent or thread count, and never reads threads", async () => {
			const served = serve(reportAnswer());
			const user = userEvent.setup();
			renderPage();
			const el = await openFile(user, "perf/report.md");
			await shows(el, "p95: 120ms");
			expect(
				within(el).queryByRole("button", { name: "Comment on file" }),
			).toBeNull();
			expect(screen.queryByRole("button", { name: /^Comment/ })).toBeNull();
			expect(screen.queryByRole("button", { name: /Ask agent/ })).toBeNull();
			expect(screen.queryByRole("tab", { name: /Threads/ })).toBeNull();
			expect(screen.queryByTestId("tree-threads")).toBeNull();
			expect(
				screen.queryByRole("status", { name: "Loading comments" }),
			).toBeNull();
			// Its lines' gutters start no thread either.
			expect(el.querySelector("[data-testid='line-comment']")).toBeNull();
			const read = served.calls.map((c) => new URL(c.url, "http://x").pathname);
			for (const path of read) {
				expect(path).not.toMatch(
					/^\/api\/(threads|overview|comments|agent|placements|rereview|review)\b/,
				);
			}
		});

		it("a selection offers marks only, never Comment or Ask agent", async () => {
			serve(reportAnswer());
			const user = userEvent.setup();
			renderPage();
			const el = await openFile(user, "perf/report.md");
			await shows(el, "p99: 140ms");
			const line = el.querySelectorAll(
				"[data-testid='code']",
			)[2] as HTMLElement;
			const range = document.createRange();
			range.selectNodeContents(line);
			const selection = window.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			act(() => {
				document.dispatchEvent(new Event("selectionchange"));
			});
			await act(async () => {});
			expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
			expect(screen.queryByRole("button", { name: "Ask agent" })).toBeNull();
		});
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
					file(0, "base/perf/report.md", shown(baseV), shown(baseV), [], {
						path: "perf/report.md",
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
						"head/perf/report.md",
						shown(old),
						shown(now, {
							outdated: { fromCommit: oid("1"), patchset: 1 },
						}),
						[cluster("s1")],
						{
							path: "perf/report.md",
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

		it("Files' patch set rail, on the previous patch set by default", async () => {
			const served = serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
			});
			renderPage();
			const rail = await screen.findByRole("group", { name: "Patch sets" });
			expect(within(rail).getByTestId("ps-node-branch")).toBeTruthy();
			expect(
				within(within(rail).getByTestId("ps-node-ps1")).getByRole("button", {
					name: "comparison base",
				}),
			).toBeTruthy();
			await section("head/perf/report.md");
			const urls = served.calls.map((c) => c.url);
			expect(urls).toContain("/api/artifacts?since=1");
			expect(urls).not.toContain("/api/artifacts");
			// Never Files' engine.
			expect(urls.some((u) => u.startsWith("/api/rereview"))).toBe(false);
		});

		it("the comparison base on the branch shows the full view; the target stays put", async () => {
			const served = serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
			});
			const user = userEvent.setup();
			renderPage();
			await section("head/perf/report.md");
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
			expect(await section("perf/report.md")).toBeTruthy();
		});

		it("a side unchanged since reads as unchanged; a changed one diffs old head against new", async () => {
			serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: sinceAnswer() },
			});
			const user = userEvent.setup();
			renderPage();
			const unchanged = await section("base/perf/report.md");
			expect(
				within(unchanged).getByLabelText("Unchanged since PS 1"),
			).toBeTruthy();
			const changed = await openFile(user, "head/perf/report.md");
			expect(
				within(changed)
					.getByTestId("artifact-outdated")
					.getAttribute("data-side"),
			).toBe("head");
			expect(await markBox(changed)).toBeTruthy();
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
				files: { total: 0, reviewed: 0, crossedOff: 0, done: 0 },
			};
			serve(reportAnswer(), {
				session: session([1, 2]),
				since: { 1: answer },
			});
			renderPage();
			await section("base/perf/report.md");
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
			const el = await openFile(user, "head/perf/report.md");
			await user.click(await markBox(el));
			await waitFor(() =>
				expect(served.calls.some((c) => c.init?.method === "POST")).toBe(true),
			);
			const post = served.calls.find((c) => c.init?.method === "POST");
			expect(post?.url).toBe("/api/artifacts/states?since=1");
			expect(JSON.parse(String(post?.init?.body))).toMatchObject({
				revision: "since1",
				changes: [{ key: "s1", state: "reviewed" }],
			});
		});
	});

	it("the progress bar counts artifact lines only, never the review's", async () => {
		const served = serve(reportAnswer());
		renderPage();
		await section("perf/report.md");
		const bar = screen.getByRole("progressbar", { name: "Review progress" });
		expect(bar.getAttribute("aria-valuetext")).toContain(
			"1 / 3 lines reviewed",
		);
		expect(served.calls.some((c) => c.url.startsWith("/api/review"))).toBe(
			false,
		);
	});

	it('unshared versions read "not shared"', async () => {
		serve(reportAnswer());
		renderPage();
		const user = userEvent.setup();
		const el = await section("perf/report.md");
		expect(within(el).getByLabelText("Not shared")).toBeTruthy();
		await user.click(
			within(el).getByRole("button", { name: "Compare versions" }),
		);
		const options = within(within(el).getByLabelText("To")).getAllByRole(
			"option",
		);
		expect(
			options.filter((o) => o.textContent?.includes("not shared")).length,
		).toBeGreaterThan(0);
	});

	it("marks a cluster through the artifacts route, never the review's", async () => {
		const marked = reportAnswer({
			progress: progress({ total: 3, reviewed: 3 }),
		});
		const first = marked.files[0];
		if (first) {
			marked.files[0] = {
				...first,
				clusters: [cluster("k1", { state: "reviewed" })],
			};
		}
		const served = serve(reportAnswer(), { post: () => json(marked) });
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "perf/report.md");
		await user.click(await markBox(el));
		await waitFor(() =>
			expect(served.calls.some((c) => c.init?.method === "POST")).toBe(true),
		);
		const post = served.calls.find((c) => c.init?.method === "POST");
		expect(post?.url).toBe("/api/artifacts/states");
		expect(JSON.parse(String(post?.init?.body))).toMatchObject({
			revision: "rev1",
			changes: [{ key: "k1", state: "reviewed" }],
		});
	});

	describe("a carried mark: Inconclusive review (owner, 2026-12-07)", () => {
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

		it("a yellow chip on the cluster, unticked, counted apart from reviewed", async () => {
			serve(carriedAnswer());
			const user = userEvent.setup();
			renderPage();
			const el = await openFile(user, "perf/report.md");
			const chip = await within(el).findByRole("button", {
				name: "Inconclusive review",
			});
			expect(chip.className).toContain("text-warn");
			expect(((await markBox(el)) as HTMLInputElement).checked).toBe(false);
			const bar = screen.getByRole("progressbar", { name: "Review progress" });
			expect(bar.getAttribute("aria-valuetext")).toContain("0 / 3");
			const count = screen.getByRole("img", {
				name: "Inconclusive review: 3 lines",
			});
			expect(count.className).toContain("text-warn");
		});

		it("shows its chip on a Rendered Markdown block too", async () => {
			const answer = carriedAnswer();
			const first = answer.files[0];
			if (first) answer.files[0] = { ...first, markdownBlocks: true };
			serve(answer, {
				blobs: { [v1.id]: "p95: 120ms\n", [v2.id]: "p95: 80ms\np99: 140ms\n" },
			});
			const user = userEvent.setup();
			renderPage();
			const el = await openFile(user, "perf/report.md");
			await user.click(
				await within(el).findByRole("button", { name: "Rendered" }),
			);
			await waitFor(() =>
				expect(el.getAttribute("data-renderer")).toBe("markdown"),
			);
			expect(
				await within(el).findByRole("button", { name: "Inconclusive review" }),
			).toBeTruthy();
		});

		it("counts in the unit picked", async () => {
			serve(carriedAnswer());
			const user = userEvent.setup();
			renderPage();
			await section("perf/report.md");
			await user.click(screen.getByRole("radio", { name: "Clusters" }));
			expect(
				screen.getByRole("img", { name: "Inconclusive review: 1 cluster" }),
			).toBeTruthy();
		});

		it("shows no count or chip when nothing is inconclusive", async () => {
			serve(reportAnswer());
			const user = userEvent.setup();
			renderPage();
			const el = await openFile(user, "perf/report.md");
			await markBox(el);
			expect(
				screen.queryByRole("img", { name: /^Inconclusive review/ }),
			).toBeNull();
			expect(
				screen.queryByRole("button", { name: "Inconclusive review" }),
			).toBeNull();
		});

		it("one click on the chip marks the cluster reviewed again", async () => {
			const marked = reportAnswer({
				progress: progress({ total: 3, reviewed: 3 }),
			});
			const first = marked.files[0];
			if (first) {
				marked.files[0] = {
					...first,
					clusters: [cluster("k1", { state: "reviewed" })],
				};
			}
			const served = serve(carriedAnswer(), { post: () => json(marked) });
			const user = userEvent.setup();
			renderPage();
			const el = await openFile(user, "perf/report.md");
			await user.click(
				await within(el).findByRole("button", { name: "Inconclusive review" }),
			);
			await waitFor(() =>
				expect(
					screen.queryByRole("button", { name: "Inconclusive review" }),
				).toBeNull(),
			);
			await waitFor(() =>
				expect(served.calls.some((c) => c.init?.method === "POST")).toBe(true),
			);
			const post = served.calls.find((c) => c.init?.method === "POST");
			expect(JSON.parse(String(post?.init?.body)).changes).toEqual([
				{ key: "k1", state: "reviewed" },
			]);
		});

		it("is locked when not writable", async () => {
			serve(carriedAnswer({ writable: false }));
			const user = userEvent.setup();
			renderPage();
			const el = await openFile(user, "perf/report.md");
			const chip = await within(el).findByRole("button", {
				name: "Inconclusive review",
			});
			expect(chip.getAttribute("aria-disabled")).toBe("true");
		});
	});

	it("reads, and offers no upload or marks, when not writable", async () => {
		serve(reportAnswer({ writable: false }));
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "perf/report.md");
		const box = (await markBox(el)) as HTMLInputElement;
		expect(box.disabled || box.getAttribute("aria-disabled") === "true").toBe(
			true,
		);
		expect(screen.queryByRole("button", { name: "Attach a file" })).toBeNull();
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
		const page = await screen.findByTestId("artifacts-page");
		await waitFor(() => expect(page.textContent).toContain("onerror"));
		expect(page.querySelector("img[onerror]")).toBeNull();
	});

	it("renders a Markdown version with Files' renderer, sanitized", async () => {
		const hostile = [
			"# Report",
			"",
			'<img src=x onerror="window.__pwned=1">',
			"",
			"<script>window.__pwned=2</script>",
			"",
			"[click](javascript:window.__pwned=3)",
			"",
			"![remote](https://evil.example/track.png)",
			"",
			"safe text",
		];
		const v = version("01md00000000000000000000001", { path: "notes.md" });
		serve(
			response({
				files: [
					{
						...file(0, "notes.md", null, shown(v), [
							cluster("m", {
								oldStart: 0,
								oldCount: 0,
								newStart: 1,
								newCount: hostile.length,
								removed: [],
								added: hostile,
								lines: hostile.length,
							}),
						]),
						status: "added",
						markdownBlocks: true,
					},
				],
			}),
		);
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "notes.md");
		await user.click(
			await within(el).findByRole("button", { name: "Rendered" }),
		);
		await waitFor(() => expect(el.textContent).toContain("safe text"));
		expect(el.querySelector("[onerror]")).toBeNull();
		expect(el.querySelector("script")).toBeNull();
		for (const a of el.querySelectorAll("a")) {
			expect(a.getAttribute("href") ?? "").not.toMatch(/^\s*javascript:/i);
		}
		expect(el.querySelector('[src*="evil"]')).toBeNull();
		expect((window as { __pwned?: number }).__pwned).toBeUndefined();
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
		const el = await section("perf/report.md");
		// Icons, named in their tooltips: never text on the header.
		expect(within(el).getByLabelText("Attached by octo")).toBeTruthy();
		expect(
			within(el).getByLabelText("Attached by dana's agent (fake-acp)"),
		).toBeTruthy();
		expect(within(el).getByTestId("file-extra").textContent).not.toContain(
			"octo",
		);
	});

	it("a refused mark never reads reviewed: rolled back and said", async () => {
		serve(reportAnswer(), {
			post: () => json({ error: "Could not save" }, 409),
		});
		const user = userEvent.setup();
		renderPage();
		const el = await openFile(user, "perf/report.md");
		await user.click(await markBox(el));
		expect(
			await screen.findByText(/The artifacts changed: reloaded/),
		).toBeTruthy();
		// The mark is dropped: open again (a finished file closes), unticked.
		const again = await openFile(user, "perf/report.md");
		expect(((await markBox(again)) as HTMLInputElement).checked).toBe(false);
	});
});
