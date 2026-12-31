// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	cleanup,
	createEvent,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage, AgentThread } from "../../shared/agent";
import { type CodeAddress, codeAddress } from "../../shared/codeRef";
import type { ReviewView, SessionInfo } from "../../shared/types";
import { reviewQuery, sessionQuery } from "../api";
import { parseFilesSearch } from "../files/landing";
import { GlossaryText } from "../glossary/GlossaryText";
import { parseSearch, stringifySearch } from "../search";
import { AgentMarkdown } from "./AgentMarkdown";
import { addressSearch } from "./codeLinks";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const C9 = "9".repeat(40);
const B = "b".repeat(40);
const B2 = "c".repeat(40);

const patchsets = [
	{ number: 1, head: C1, mergeBase: B },
	{ number: 2, head: C2, mergeBase: B },
	{ number: 3, head: C2, mergeBase: B2 },
];

const address = (over: Partial<CodeAddress> = {}): CodeAddress => ({
	owner: "acme",
	repo: "widget",
	number: 124,
	commit: C2,
	path: "src/client.ts",
	start: 88,
	end: 91,
	side: "RIGHT",
	...over,
});
const link = (text: string, over: Partial<CodeAddress> = {}) =>
	`[${text}](${codeAddress(address(over))})`;

const fetchSpy = vi.fn(() => Promise.reject(new Error("no fetch in a render")));
beforeEach(() => vi.stubGlobal("fetch", fetchSpy));
afterEach(() => {
	cleanup();
	fetchSpy.mockClear();
	vi.unstubAllGlobals();
});

async function show(ui: React.ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(reviewQuery().queryKey, {
		files: [{ path: "src/client.ts" }, { path: "docs/my notes.md" }],
	} as unknown as ReviewView);
	client.setQueryData(sessionQuery.queryKey, {
		pr: { owner: "Acme", repo: "widget", number: 124 },
		patchsets,
	} as unknown as SessionInfo);
	const root = createRootRoute();
	const route = (path: string, component: () => React.ReactNode) =>
		createRoute({
			getParentRoute: () => root,
			path,
			component,
			validateSearch: path.endsWith("files") ? parseFilesSearch : undefined,
		});
	const router = createRouter({
		routeTree: root.addChildren([
			route("/r/$id/overview", () => ui),
			route("/r/$id/files", () => <p data-testid="files-page" />),
			route("/pr/$owner/$repo/$number", () => null),
		]),
		history: createMemoryHistory({ initialEntries: ["/r/RV1/overview"] }),
		parseSearch,
		stringifySearch,
	});
	const { container } = render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	await waitFor(() => expect(container.textContent).not.toBe(""));
	return { router, container };
}

/** Everywhere crb draws the agent's text. */
const PLACES: [string, (text: string) => React.ReactNode][] = [
	["an answer", (text) => <AgentMarkdown text={text} head={C1} />],
	[
		"a definition or a chapter's text",
		(text) => <GlossaryText text={text} onLink={() => {}} />,
	],
];

const search = (a: HTMLElement) =>
	Object.fromEntries(
		new URL(a.getAttribute("href") ?? "", "http://x").searchParams,
	);

describe.each(PLACES)("a code link in %s", (_, draw) => {
	it("to this PR opens here, at the commit and lines it names, with no icon", async () => {
		const { router } = await show(draw(`See ${link("the `retry`")} there.`));
		const a = await screen.findByRole("link", { name: "the retry" });
		expect(a.getAttribute("target")).toBeNull();
		expect(a.querySelector("svg")).toBeNull();
		expect(a.querySelector("code")?.textContent).toBe("retry");
		expect(new URL(a.getAttribute("href") ?? "", "http://x").pathname).toBe(
			"/r/RV1/files",
		);
		expect(search(a)).toEqual({
			path: "src/client.ts",
			line: "88",
			end: "91",
			side: "RIGHT",
			ps: "2",
			from: "branch",
		});
		fireEvent.click(a);
		await screen.findByTestId("files-page");
		expect(router.state.location.pathname).toBe("/r/RV1/files");
	});

	it("to another PR opens a new tab through the opening page, and says so", async () => {
		await show(
			draw(
				link("the server side", {
					repo: "api",
					number: 87,
					commit: C9,
					path: "a b/c#?.go",
					start: 3,
					end: 3,
				}),
			),
		);
		const a = await screen.findByRole("link", { name: "the server side" });
		expect(a.getAttribute("target")).toBe("_blank");
		expect(a.getAttribute("rel")).toBe("noopener");
		expect(new URL(a.getAttribute("href") ?? "", "http://x").pathname).toBe(
			"/pr/acme/api/87",
		);
		expect(search(a)).toEqual({
			commit: C9,
			path: "a b/c#?.go",
			line: "3",
			side: "RIGHT",
		});
		// The click is the browser's: nothing here holds it back.
		const click = createEvent.click(a, { button: 0 });
		fireEvent(a, click);
		expect(click.defaultPrevented).toBe(false);
		// The last word holds the icon: they never part.
		const kept = a.querySelector(".whitespace-nowrap");
		expect(kept?.textContent).toBe("side");
		expect(kept?.querySelector("svg")).not.toBeNull();
		fireEvent.focus(a);
		const tip = await screen.findByRole("tooltip");
		expect(tip.textContent).toContain("acme/api#87");
		expect(tip.textContent).toContain("a b/c#?.go:3");
		expect(tip.textContent).toContain(`at ${C9.slice(0, 7)}`);
		expect(tip.textContent).toContain("Opens in a new tab");
	});

	it("a misleading text can't hide the target", async () => {
		await show(
			draw(
				link("client.ts:88", {
					repo: "evil",
					path: "x\u202egnp.sh",
					number: 1,
				}),
			),
		);
		const a = await screen.findByRole("link", { name: "client.ts:88" });
		fireEvent.focus(a);
		const tip = await screen.findByRole("tooltip");
		expect(tip.textContent).toContain("acme/evil#1");
		expect(tip.textContent).toContain("x\\u{202e}gnp.sh:88–91");
	});

	it.each([
		["a repo that climbs", `crb:code/../../1/${C1}/a.ts:1`],
		["an encoded climb", `crb:code/acme/widget/1/${C1}/%2e%2e/a.ts:1`],
		["a script for a commit", "crb:code/acme/widget/1/javascript:alert(1)/a:1"],
		["nothing more", "crb:code/"],
	])(
		"an address that isn't one (%s) is muted words with why, never a link",
		async (_n, href) => {
			const { container } = await show(draw(`See [token.ts](<${href}>).`));
			const bad = await screen.findByTestId("agent-code-link-bad");
			expect(bad.textContent).toBe("token.ts");
			expect(container.querySelector("a")).toBeNull();
			fireEvent.focus(bad);
			expect((await screen.findByRole("tooltip")).textContent).toBe(
				"Not a code link crb can open",
			);
		},
	);

	it("path:line as a link's address opens a file of this PR, its path as written or encoded", async () => {
		await show(
			draw(
				"[one](src/client.ts:2-4), [two](docs/my%20notes.md:7), [no](x.ts:1)",
			),
		);
		const one = await screen.findByRole("link", { name: "one" });
		expect(search(one)).toMatchObject({
			path: "src/client.ts",
			line: "2",
			end: "4",
		});
		expect(search(screen.getByRole("link", { name: "two" }))).toMatchObject({
			path: "docs/my notes.md",
			line: "7",
		});
		expect(screen.queryByRole("link", { name: "no" })).toBeNull();
		fireEvent.focus(one);
		expect((await screen.findByRole("tooltip")).textContent).toBe(
			"src/client.ts:2–4",
		);
	});

	it("a label's markup is only marks: no image, script or link of its own", async () => {
		const { container } = await show(
			draw(
				link(
					'<img src=x onerror="alert(1)"><script>alert(2)</script>**bold** x',
				),
			),
		);
		const a = await screen.findByTestId("agent-code-link");
		expect(a.querySelector("strong")?.textContent).toBe("bold");
		expect(container.querySelector("img, script")).toBeNull();
		expect(container.innerHTML).not.toMatch(/onerror|crb-ref|crb:code/);
	});

	it("asks for nothing when drawn", async () => {
		await show(draw(`${link("a")} ${link("b", { repo: "api", number: 87 })}`));
		await screen.findByRole("link", { name: "b" });
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("where a code address of this PR lands", () => {
	it("in the patch set at its commit, else the commit; in full unless it names a since view", () => {
		expect(addressSearch(address(), patchsets)).toMatchObject({
			ps: 2,
			from: "branch",
		});
		expect(addressSearch(address({ commit: C9 }), patchsets)).toMatchObject({
			head: C9,
			from: "branch",
		});
		expect(addressSearch(address({ from: C1 }), patchsets)).toMatchObject({
			ps: 2,
			from: 1,
		});
		// Someone else's patch set: the same code, in full.
		expect(addressSearch(address({ from: C9 }), patchsets).from).toBe("branch");
	});

	it("removed code goes to the patch set on its merge base, of two at one commit", () => {
		expect(
			addressSearch(address({ side: "LEFT", base: B2 }), patchsets),
		).toMatchObject({ ps: 3, side: "LEFT", base: B2 });
	});
});

describe("a suggested comment (CAR-83)", () => {
	it("holds GitHub's permanent link before the reviewer sees it", async () => {
		const text = `See ${link("the retry", { repo: "api", number: 87 })}.`;
		await show(<AgentMarkdown text={`\`\`\`comment\n${text}\n\`\`\``} />);
		expect(await screen.findByTestId("agent-comment")).toHaveTextContent(
			`See [the retry](https://github.com/acme/api/blob/${C2}/src/client.ts#L88-L91).`,
		);
	});
});

describe("a path:line link in a suggested comment (CAR-267)", () => {
	const text = "Do:\n\n```comment\nSee [the retry](src/client.ts:88).\n```";
	const answered = (view?: { right: string }) => {
		const message = {
			id: "a1",
			by: "ai",
			at: "",
			text,
			replyTo: "h1",
		} as AgentMessage;
		const thread = {
			id: "t1",
			anchor: { subject: "review" },
			messages: [{ id: "h1", by: "human", at: "", text: "?", view }, message],
		} as unknown as AgentThread;
		return <AgentMarkdown text={text} comment={{ thread, message }} />;
	};

	it("shows GitHub's permanent link at the head the question was asked on", async () => {
		await show(answered({ right: C2 }));
		expect(await screen.findByTestId("agent-comment")).toHaveTextContent(
			`See [the retry](https://github.com/Acme/widget/blob/${C2}/src/client.ts#L88).`,
		);
	});

	it("shows plain text when no head is known: never an address that leads nowhere", async () => {
		await show(answered());
		expect(await screen.findByTestId("agent-comment")).toHaveTextContent(
			"See the retry (src/client.ts:88).",
		);
	});
});
