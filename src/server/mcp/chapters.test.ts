import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture";
import type { AgentStatus, AgentThread } from "../../shared/agent";
import { CHAPTERS_INSTRUCTION } from "../../shared/agent";
import { buildApp } from "../app";
import {
	type ChaptersCheck,
	ChaptersRefusedError,
	ReviewChapters,
} from "../chapters/review";
import { ChaptersStore } from "../chapters/store";
import { configDir } from "../paths";
import { SessionRegistry } from "../registry";
import type { CrbEvent } from "../review/events";
import { RefStore } from "../review/refStore";
import type { Session } from "../session";
import { CHAPTERS_TOOLS, chaptersRefusal, LIST_CUT } from "./chaptersTools";

// Real git and fake-gh processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

type Tool = { error: boolean; value: Record<string, unknown> };
type Refusal = { error: string; message: string };
type FileOut = {
	path: string;
	whole?: true;
	old?: [number, number][];
	new?: [number, number][];
	lines: number;
};
type ChapterOut = {
	id: string;
	number?: string;
	title: string;
	intro: string;
	lines: number;
	reviewed: number;
	files: FileOut[];
	chapters?: ChapterOut[];
};
type View = {
	head: { commit: string; patchset: number | null; newer?: true };
	split: null | {
		overview: string;
		flow: { step: string; chapter?: string }[];
		chapters: ChapterOut[];
		unplaced: FileOut[];
		lines: { placed: number; total: number };
	};
};
type Check = {
	stored: boolean;
	chapters: { id: string; number?: string; title: string; lines: number }[];
	lines: { placed: number; total: number };
	unplaced: FileOut[];
	twice: unknown[];
	unmatched: unknown[];
	faults: string[];
	counts: { twice: number; unmatched: number; faults: number };
};

/** The bidi, zero-width and control characters no answer may carry. */
const HIDDEN = (text: string): string[] =>
	[...text].filter((c) => {
		const n = c.codePointAt(0) ?? 0;
		return (
			(n < 0x20 && n !== 0x0a && n !== 0x09) ||
			n === 0x061c ||
			(n >= 0x200b && n <= 0x200f) ||
			(n >= 0x202a && n <= 0x202e) ||
			(n >= 0x2066 && n <= 0x2069)
		);
	});

/**
 * The agent's chapters tools (CAR-34) through crb's MCP, against a real
 * review: a.txt changes lines 2 and 26 (old and new), new.txt adds line 1.
 */
describe("/mcp chapters tools (CAR-536)", () => {
	let pr: PrFixture;
	let registry: SessionRegistry;
	let id: string;
	let app: FastifyInstance;
	let host: string;
	let clients: Client[];

	beforeEach(async () => {
		pr = createPrFixture();
		registry = new SessionRegistry();
		({ id } = await registry.open({ pr: pr.arg }));
		clients = [];
		app = await buildApp(registry, { accessKey: null, mcpKeepAliveMs: 50 });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const address = app.server.address();
		if (!address || typeof address === "string") throw new Error("no port");
		host = `127.0.0.1:${address.port}`;
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(clients.map((c) => c.close().catch(() => {})));
		await app.close();
		await registry.closeAll();
		await pr.cleanup();
	});

	const api = (url: string, method = "GET", payload?: unknown) =>
		app.inject({
			method: method as "GET",
			url: `/api/r/${id}${url}`,
			headers: { host },
			...(payload === undefined ? {} : { payload: payload as object }),
		});
	const status = async (): Promise<AgentStatus> => (await api("/agent")).json();
	const link = () => `http://${host}/r/${id}`;
	const session = async () => (await registry.get(id)) as Session;
	/** The chapters ref's events, as stored. */
	const stored = async (): Promise<CrbEvent[]> => {
		const s = (await session()) as unknown as { repo: string; viewer: string };
		return new ChaptersStore(new RefStore(s.repo), id, s.viewer).events();
	};

	const connect = async (): Promise<Client> => {
		const client = new Client({ name: "test-session", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`http://${host}/mcp`)),
		);
		clients.push(client);
		return client;
	};
	const call = async (
		client: Client,
		name: string,
		args: Record<string, unknown>,
	): Promise<Tool> => {
		const r = await client.callTool({ name, arguments: args });
		const [first] = r.content as { type: string; text: string }[];
		return { error: r.isError === true, value: JSON.parse(first?.text ?? "") };
	};
	/** attach, Approve in the page, attach again: the approved result. */
	const attach = async (client: Client) => {
		const asked = await call(client, "attach", {
			review: link(),
			name: "carbonless · main",
			machine: "devbox",
			harness: "Claude Code 2.1",
		});
		const request = asked.value.request as string;
		const ok = await api(`/agent/join/${request}`, "POST", { approve: true });
		expect(ok.statusCode, ok.body).toBe(200);
		const approved = await call(client, "attach", {
			review: link(),
			name: "carbonless · main",
			request,
		});
		expect(approved.value.state).toBe("approved");
		return approved.value as { token: string; instructions: string };
	};
	const joined = async () => {
		const client = await connect();
		const { token, instructions } = await attach(client);
		return {
			token,
			instructions,
			client,
			ok: async <T = Record<string, unknown>>(
				name: string,
				args: Record<string, unknown> = {},
			): Promise<T> => {
				const r = await call(client, name, { token, ...args });
				expect(r.error, `${name}: ${JSON.stringify(r.value)}`).toBe(false);
				return r.value as T;
			},
			refused: async (name: string, args: Record<string, unknown>) => {
				const r = await call(client, name, { token, ...args });
				expect(r.error, `${name} ${JSON.stringify(args)}`).toBe(true);
				return r.value as Refusal;
			},
		};
	};
	type Agent = Awaited<ReturnType<typeof joined>>;

	/** A split of the fixture: chapter 1 holds a.txt's first change, 2 the rest but new.txt. */
	const SPLIT = (head: string) => ({
		head,
		overview: "Two edits to a.txt and a new file.",
		flow: [{ step: "Read the first edit", chapter: "1" }],
		chapters: [
			{
				title: "The first edit",
				intro: "Line 2 of `a.txt:2`.",
				files: [{ path: "a.txt", new: [[1, 10]], old: [[1, 10]] }],
			},
			{
				title: "The rest",
				intro: "What is left.",
				files: [{ path: "a.txt", rest: true }],
			},
		],
	});
	const setSplit = (a: Agent) => a.ok<Check>("set_chapters", SPLIT(pr.head()));

	it("chapters_guide answers the default, then the reviewer's file", async () => {
		const a = await joined();
		const first = await a.ok<{ guide: string; source: string }>(
			"chapters_guide",
		);
		expect(first.source).toBe("default");
		expect(first.guide.startsWith("# Review chapters\n")).toBe(true);
		mkdirSync(configDir(), { recursive: true });
		writeFileSync(join(configDir(), "chapters-guide.md"), "# Mine\n");
		expect(await a.ok("chapters_guide")).toEqual({
			guide: "# Mine\n",
			source: "own",
		});
		// One too large: the default, and why, never the folder's path.
		writeFileSync(join(configDir(), "chapters-guide.md"), "x".repeat(65_537));
		const big = await a.ok<{ source: string; note: string }>("chapters_guide");
		expect(big.source).toBe("default");
		expect(big.note).toBe("chapters-guide.md is over 64 KiB");
		expect(JSON.stringify(big)).not.toContain(configDir());
	});

	it("chapters on a PR with no split", async () => {
		const a = await joined();
		expect(await a.ok<View>("chapters")).toEqual({
			head: { commit: pr.head(), patchset: null },
			split: null,
		});
		expect(await stored()).toEqual([]);
	});

	it("set_chapters stores a split and chapters reads it back, with ids, numbers and inclusive ranges", async () => {
		const a = await joined();
		const check = await setSplit(a);
		expect(check).toMatchObject({
			stored: true,
			lines: { placed: 4, total: 5 },
			twice: [],
			unmatched: [],
			faults: [],
			counts: { twice: 0, unmatched: 0, faults: 0 },
		});
		expect(check).not.toHaveProperty("started");
		expect(check).not.toHaveProperty("limits");
		expect(check.chapters.map((c) => [c.number, c.title, c.lines])).toEqual([
			["1", "The first edit", 2],
			["2", "The rest", 2],
		]);
		for (const c of check.chapters) expect(c.id).toMatch(/^[0-9a-z]{26}$/);
		expect(check.unplaced).toEqual([
			{ path: "new.txt", whole: true, lines: 1 },
		]);
		const view = await a.ok<View>("chapters");
		// The first split started patch set 1.
		expect(view.head).toEqual({ commit: pr.head(), patchset: 1 });
		const [one, two] = view.split?.chapters ?? [];
		expect(one).toMatchObject({
			id: check.chapters[0]?.id,
			number: "1",
			title: "The first edit",
			intro: "Line 2 of `a.txt:2`.",
			lines: 2,
			reviewed: 0,
			files: [{ path: "a.txt", old: [[2, 2]], new: [[2, 2]], lines: 2 }],
		});
		expect(two?.files).toEqual([
			{ path: "a.txt", old: [[26, 26]], new: [[26, 26]], lines: 2 },
		]);
		expect(view.split?.flow).toEqual([
			{ step: "Read the first edit", chapter: check.chapters[0]?.id },
		]);
		expect(view.split?.lines).toMatchObject({ placed: 4, total: 5 });
	});

	it("a dry run answers the check and stores nothing", async () => {
		const a = await joined();
		const check = await a.ok<Check>("set_chapters", {
			...SPLIT(pr.head()),
			dryRun: true,
		});
		expect(check).toMatchObject({
			stored: false,
			lines: { placed: 4, total: 5 },
		});
		// A dry run with faults answers them, and stores nothing either.
		const bad = await a.ok<Check>("set_chapters", {
			...SPLIT(pr.head()),
			chapters: [
				{
					title: "x".repeat(121),
					intro: "",
					files: [{ path: "nope.txt", whole: true }],
				},
			],
			flow: [],
			dryRun: true,
		});
		expect(bad.stored).toBe(false);
		expect(bad.unmatched).toHaveLength(1);
		expect(bad.faults.join(" ")).toContain("121");
		expect(await stored()).toEqual([]);
		expect((await a.ok<View>("chapters")).head.patchset).toBeNull();
	});

	it("each refusal is a chapters-refused error naming its fault", async () => {
		const a = await joined();
		const head = pr.head();
		const other = await a.refused("set_chapters", SPLIT("f".repeat(40)));
		expect(other.error).toBe("chapters-refused");
		expect(other.message).toBe(
			`The review's head is now ${head} (no patch set yet). Read chapters again.`,
		);
		const two = await a.refused("set_chapters", {
			...SPLIT(head),
			chapters: [
				{ title: "A", intro: "", files: [{ path: "a.txt", whole: true }] },
				{ title: "B", intro: "", files: [{ path: "a.txt", new: [[2, 2]] }] },
			],
			flow: [],
		});
		expect(two.error).toBe("chapters-refused");
		expect(two.message).toContain("lines given to two chapters");
		const none = await a.refused("set_chapters", {
			...SPLIT(head),
			chapters: [
				{ title: "A", intro: "", files: [{ path: "a.txt", new: [[5, 9]] }] },
			],
			flow: [],
		});
		expect(none.message).toContain("matches nothing");
		const limit = await a.refused("set_chapters", {
			...SPLIT(head),
			chapters: [
				{
					title: "t".repeat(121),
					intro: "",
					files: [{ path: "a.txt", whole: true }],
				},
			],
			flow: [],
		});
		expect(limit.message).toContain("121");
		expect(limit.message).toContain("120");
		// Nothing was stored, and no patch set started.
		expect(await stored()).toEqual([]);
		const first = await setSplit(a);
		const again = await a.refused("set_chapters", SPLIT(head));
		expect(again.message).toContain("replace: true");
		expect(again.message).toContain("This replaces 2 chapters");
		const neither = await a.refused("arrange_chapters", {
			head,
			chapters: [{ id: first.chapters[0]?.id }],
		});
		expect(neither.message).toContain(first.chapters[1]?.id as string);
		const unknown = await a.refused("place_lines", {
			head,
			moves: [
				{
					chapter: "01k9e6m2q8x4v7c3n5b0h1j2zz",
					files: [{ path: "new.txt", whole: true }],
				},
			],
		});
		expect(unknown.message).toContain("is not in the split");
		// After the first split the head names its patch set.
		const moved = await a.refused("place_lines", {
			head: "f".repeat(40),
			moves: [],
		});
		expect(moved.message).toBe(
			`The review's head is now ${head} (patch set 1). Read chapters again.`,
		);
		// Each refusal stored nothing: the set's event alone.
		expect((await stored()).map((e) => e.type)).toEqual(["chapters-set"]);
	});

	it("a head, a path and an id are compared as text only", async () => {
		const a = await joined();
		const head = pr.head();
		// A name git would resolve to the head is still another head.
		for (const h of [
			"HEAD",
			head.slice(0, 12),
			head.toUpperCase(),
			` ${head}`,
		]) {
			const r = await a.refused("set_chapters", SPLIT(h));
			expect(r.message, h).toContain(`is now ${head}`);
		}
		// A path that names the same file to git or a file system is no path of the diff.
		for (const path of ["./a.txt", "A.TXT", "a.txt/", "x/../a.txt"]) {
			const r = await a.refused("set_chapters", {
				...SPLIT(head),
				chapters: [{ title: "A", intro: "", files: [{ path, whole: true }] }],
				flow: [],
			});
			expect(r.message, path).toContain("matches nothing");
		}
		const { chapters } = await setSplit(a);
		const id1 = chapters[0]?.id as string;
		// An id is its exact text: upper case or padded is another.
		for (const chapter of [id1.toUpperCase(), ` ${id1}`]) {
			const r = await a.refused("place_lines", {
				head,
				moves: [{ chapter, files: [{ path: "new.txt", whole: true }] }],
			});
			expect(r.message, chapter).toContain("is not in the split");
		}
	});

	it("place_lines places what was left and the check lists no unplaced file", async () => {
		const a = await joined();
		const { chapters } = await setSplit(a);
		const check = await a.ok<Check>("place_lines", {
			head: pr.head(),
			moves: [
				{
					chapter: chapters[1]?.id,
					files: [{ path: "new.txt", rest: true, test: true }],
				},
			],
		});
		expect(check).toMatchObject({
			stored: true,
			lines: { placed: 5, total: 5 },
			unplaced: [],
		});
		expect(check.chapters.map((c) => c.lines)).toEqual([2, 3]);
	});

	it("edit_chapter and arrange_chapters answer the split as it now is", async () => {
		const a = await joined();
		const { chapters } = await setSplit(a);
		const [c1, c2] = chapters.map((c) => c.id);
		const edited = await a.ok<View>("edit_chapter", {
			head: pr.head(),
			chapter: c2,
			title: "Everything else",
		});
		expect(edited.split?.chapters.map((c) => c.title)).toEqual([
			"The first edit",
			"Everything else",
		]);
		const overview = await a.ok<View>("edit_chapter", {
			head: pr.head(),
			chapter: "overview",
			overview: "Short.",
			flow: [{ step: "Start", chapter: c2 }],
		});
		expect(overview.split?.overview).toBe("Short.");
		expect(overview.split?.flow).toEqual([{ step: "Start", chapter: c2 }]);
		const arranged = await a.ok<View>("arrange_chapters", {
			head: pr.head(),
			chapters: [{ id: c2 }, { title: "New", intro: "Empty for now." }],
			delete: [c1],
		});
		expect(
			arranged.split?.chapters.map((c) => [c.number, c.title, c.lines]),
		).toEqual([
			["1", "Everything else", 2],
			["2", "New", 0],
		]);
		// The deleted chapter's lines are in no chapter now.
		expect(arranged.split?.unplaced.map((f) => f.path)).toEqual([
			"a.txt",
			"new.txt",
		]);
	});

	it("a write names the agent", async () => {
		const a = await joined();
		await setSplit(a);
		const [set] = (await stored()) as (CrbEvent & {
			by: string;
			agent?: unknown;
		})[];
		expect(set?.type).toBe("chapters-set");
		expect(set?.by).toBe("ai");
		expect(set?.agent).toEqual({
			name: "carbonless · main",
			version: "Claude Code 2.1",
			via: "mcp",
			machine: "devbox",
		});
	});

	it("a title, an intro, an overview and a flow step with HTML, a script tag, a javascript: link and bidi characters are stored as cleaned text and read back as data", async () => {
		const a = await joined();
		const title = "<b>Bold</b>\u202e<script>alert(1)</script>\u2066x\u2069";
		const intro =
			"[click](javascript:alert(1)) <img src=x onerror=alert(1)>\u200f\u0007done";
		const overview = "<script>steal()</script>\u202eover";
		const step = '<a href="javascript:void(0)">go</a>\u061c\u2028now';
		await a.ok("set_chapters", {
			head: pr.head(),
			overview,
			flow: [{ step, chapter: "1" }],
			chapters: [{ title, intro, files: [{ path: "a.txt", whole: true }] }],
		});
		const cleanTitle = "<b>Bold</b><script>alert(1)</script>x";
		const cleanIntro =
			"[click](javascript:alert(1)) <img src=x onerror=alert(1)>done";
		const cleanOverview = "<script>steal()</script>over";
		const cleanStep = '<a href="javascript:void(0)">go</a> now';
		// Stored cleaned: the writer's check, not the answer's. The writer
		// strips overrides, isolates and controls; it keeps the bidi marks
		// (U+200E, U+200F, U+061C) as the glossary's does, which only the
		// answer strips (below).
		const storedIntro =
			"[click](javascript:alert(1)) <img src=x onerror=alert(1)>\u200fdone";
		const storedStep = '<a href="javascript:void(0)">go</a>\u061c now';
		const [set] = (await stored()) as unknown as {
			overview: string;
			flow: { step: string }[];
			chapters: { title: string; intro: string }[];
		}[];
		expect(set?.chapters[0]).toMatchObject({
			title: cleanTitle,
			intro: storedIntro,
		});
		expect(set?.overview).toBe(cleanOverview);
		expect(set?.flow[0]?.step).toBe(storedStep);
		// Read back as plain strings, with nothing hidden.
		const raw = await a.client.callTool({
			name: "chapters",
			arguments: { token: a.token },
		});
		const text = (raw.content as { text: string }[])[0]?.text ?? "";
		expect(HIDDEN(text)).toEqual([]);
		const view = JSON.parse(text) as View;
		expect(view.split?.chapters[0]).toMatchObject({
			title: cleanTitle,
			intro: cleanIntro,
		});
		expect(view.split?.overview).toBe(cleanOverview);
		expect(view.split?.flow[0]?.step).toBe(cleanStep);
	});

	it("a wrong token is refused by every tool", async () => {
		const a = await joined();
		const bad = `${id}.${"A".repeat(43)}`;
		const head = pr.head();
		for (const [name, args] of [
			["chapters_guide", {}],
			["chapters", {}],
			["set_chapters", SPLIT(head)],
			["place_lines", { head, moves: [] }],
			["edit_chapter", { head, chapter: "overview", overview: "x" }],
			["arrange_chapters", { head, chapters: [] }],
		] as const) {
			const r = await call(a.client, name, { ...args, token: bad });
			expect(r, name).toMatchObject({
				error: true,
				value: { error: "unknown-token" },
			});
		}
		expect(await stored()).toEqual([]);
	});

	it("the four writers' descriptions start with 'Only when the reviewer asks' and say they never mark", async () => {
		const client = await connect();
		const { tools } = await client.listTools();
		const described = new Map(tools.map((t) => [t.name, t.description]));
		for (const name of [
			"set_chapters",
			"place_lines",
			"edit_chapter",
			"arrange_chapters",
		] as const) {
			const d = described.get(name) ?? "";
			expect(d, name).toBe(CHAPTERS_TOOLS[name]);
			expect(d.startsWith("Only when the reviewer asks: "), name).toBe(true);
			expect(d, name).toContain("It never marks anything reviewed.");
		}
		for (const name of ["chapters_guide", "chapters"] as const) {
			expect(described.get(name)).toBe(CHAPTERS_TOOLS[name]);
		}
	});

	it("both attach instructions carry CHAPTERS_INSTRUCTION", async () => {
		const a = await joined();
		expect(a.instructions).toContain(CHAPTERS_INSTRUCTION);
		// The spawned agent's attach: approved at once with its spawn secret.
		await call(a.client, "detach", { token: a.token });
		const agent = (await session()).agent;
		if (!agent) throw new Error("no agent");
		const secret = "S".repeat(43);
		const { request } = agent.join.admit(
			{ name: "fake-acp", machine: "devbox", harness: "1.0.0" },
			secret,
		);
		const spawned = new Client({ name: "spawned", version: "1.0.0" });
		await spawned.connect(
			new StreamableHTTPClientTransport(new URL(`http://${host}/mcp`), {
				requestInit: { headers: { "X-Crb-Spawn": secret } },
			}),
		);
		clients.push(spawned);
		const ok = await call(spawned, "attach", {
			review: link(),
			name: "fake-acp",
			request,
		});
		expect(ok.value.state).toBe("approved");
		expect(ok.value.instructions).toContain("Don't run any watch command");
		expect(ok.value.instructions).toContain(CHAPTERS_INSTRUCTION);
	});

	it("the status carries chaptersRev, which moves with a write", async () => {
		const a = await joined();
		expect((await status()).chaptersRev).toBe("");
		await setSplit(a);
		const first = (await status()).chaptersRev;
		expect(first).toMatch(/^[0-9a-f]{40}$/);
		// The first split started patch set 1: the page reads the review again.
		expect((await status()).layoutRev).toBe("1");
		const { chapters } = await a.ok<View>("chapters").then((v) => ({
			chapters: v.split?.chapters ?? [],
		}));
		await a.ok("edit_chapter", {
			head: pr.head(),
			chapter: chapters[0]?.id,
			title: "Renamed",
		});
		const second = (await status()).chaptersRev;
		expect(second).toMatch(/^[0-9a-f]{40}$/);
		expect(second).not.toBe(first);
		// No new patch set: layoutRev stays.
		expect((await status()).layoutRev).toBe("1");
		// A read moves nothing.
		await a.ok("chapters");
		expect((await status()).chaptersRev).toBe(second);
	});

	/** A review-conversation question, handed to the joined session. */
	const question = async (a: Agent) => {
		const res = await api("/agent/threads", "POST", {
			clientId: "q1",
			text: "Split this PR into chapters",
			review: true,
		});
		expect(res.statusCode, res.body).toBe(200);
		const thread = res.json() as AgentThread;
		const next = await a.ok<{ thread: string }>("next");
		expect(next.thread).toBe(thread.id);
		return thread;
	};

	it("a chapters call marks the turn, and chapters alone doesn't", async () => {
		const a = await joined();
		const thread = await question(a);
		await a.ok("chapters");
		const reading = await status();
		expect(reading.answering?.thread).toBe(thread.id);
		expect(reading.splitting).toBeUndefined();
		// A dry run is a chapters call too.
		await a.ok("set_chapters", { ...SPLIT(pr.head()), dryRun: true });
		expect((await status()).splitting).toBe(true);
	});

	it("chapters_guide marks the turn", async () => {
		const a = await joined();
		await question(a);
		await a.ok("chapters_guide");
		expect((await status()).splitting).toBe(true);
	});

	it("a turn cut after a stored write keeps it", async () => {
		const a = await joined();
		await question(a);
		const check = await setSplit(a);
		// The session goes without a reply: its turn ends there.
		await a.ok("detach");
		const view = await (await session()).chapters?.read();
		expect(view?.split?.chapters.map((c) => c.id)).toEqual(
			check.chapters.map((c) => c.id),
		);
		expect(view?.split?.lines.placed).toBe(4);
	});

	it("a failure that is no refusal answers one sentence, never the system's text", async () => {
		const a = await joined();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(ReviewChapters.prototype, "read").mockRejectedValueOnce(
			new Error("ENOENT: no such file, open '/home/someone/.cache/x'"),
		);
		const r = await a.refused("chapters", {});
		expect(r.error).toBe("unavailable");
		expect(r.message).not.toMatch(/ENOENT|\/home/);
		expect(warn).toHaveBeenCalled();
	});
});

describe("a chapters refusal's message (CAR-536)", () => {
	const check = (over: Partial<ChaptersCheck>): ChaptersCheck => ({
		stored: false,
		chapters: [],
		lines: { placed: 0, total: 10 },
		unplaced: [],
		twice: [],
		unmatched: [],
		limits: [],
		...over,
	});

	it("names every fault, then the lists as compact JSON with their counts", () => {
		const message = chaptersRefusal(
			new ChaptersRefusedError(
				"Refused: a title of 121 characters: at most 120",
				check({ limits: ["a title of 121 characters: at most 120"] }),
			),
		);
		const [head, json] = message.split("\n");
		expect(head).toBe("Refused: a title of 121 characters: at most 120");
		expect(JSON.parse(json as string)).toEqual({
			twice: [],
			unmatched: [],
			faults: ["a title of 121 characters: at most 120"],
			counts: { twice: 0, unmatched: 0, faults: 1 },
		});
	});

	it("cuts each list to its first 50 and gives the full counts", () => {
		const unmatched = Array.from({ length: 120 }, (_, i) => ({
			chapter: "01k9e6m2q8x4v7c3n5b0h1j2zz",
			entry: { path: `f${i}.ts`, whole: true },
			why: "not-in-diff" as const,
		}));
		const message = chaptersRefusal(
			new ChaptersRefusedError(
				`Refused: ${"an entry that matches nothing; ".repeat(120)}`,
				check({ unmatched, limits: ["no moves"] }),
			),
		);
		const [head, json] = message.split("\n");
		expect(head).toBe(
			`Refused: 120 entries that match nothing; 1 other faults; the first ${LIST_CUT} of each below`,
		);
		const lists = JSON.parse(json as string);
		expect(lists.unmatched).toHaveLength(LIST_CUT);
		expect(lists.unmatched[49].entry.path).toBe("f49.ts");
		expect(lists.counts).toEqual({ twice: 0, unmatched: 120, faults: 1 });
	});

	it("a refusal with no check is its message alone", () => {
		expect(
			chaptersRefusal(
				new ChaptersRefusedError(
					"Refused: the head has no split; store one with set_chapters first",
				),
			),
		).toBe("Refused: the head has no split; store one with set_chapters first");
	});
});
