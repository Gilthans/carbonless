// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGlossaryIndex, type GlossaryEntry } from "../../shared/glossary";
import type { ReviewView, SessionInfo } from "../../shared/types";
import { reviewQuery, sessionQuery } from "../api";
import { parseFilesSearch } from "../files/landing";
import { parseSearch, stringifySearch } from "../search";
import { GlossaryLine, GlossaryText } from "./GlossaryText";

const entry = (id: string, term: string, synonyms: string[] = []) =>
	({
		id,
		term,
		synonyms,
		definition: "",
		by: "human",
		books: [],
	}) satisfies GlossaryEntry;

const index = buildGlossaryIndex([
	entry("e1", "EnrichmentWorker", ["enricher"]),
	entry("e2", "Entity"),
	entry("e3", "Role"),
	entry("e4", "RoleMap"),
]);

afterEach(cleanup);

/** Rendered in a query client, as the app's pages are (no router: no file links). */
const withClient = (ui: React.ReactElement) =>
	render(
		<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
	);

describe("GlossaryText", () => {
	it("renders Markdown, sanitized: no script, handler or unsafe link reaches the page", () => {
		const { container } = withClient(
			<GlossaryText
				text={
					'**Bold** and <b>raw</b> <img src=x onerror="alert(1)"> <script>alert(2)</script> [js](javascript:alert(3)) [data](data:text/html,x)'
				}
				index={index}
				onLink={() => {}}
			/>,
		);
		expect(container.querySelector("strong")?.textContent).toBe("Bold");
		expect(container.querySelector("img, script")).toBeNull();
		expect(container.innerHTML).not.toMatch(/onerror|javascript:|data:/i);
		expect(container.querySelectorAll("a")).toHaveLength(0);
		expect(container.textContent).toContain("js data");
	});

	it("an https link opens in a new tab, noopener noreferrer", () => {
		withClient(
			<GlossaryText
				text="[docs](https://example.com/Role)"
				index={index}
				onLink={() => {}}
			/>,
		);
		const link = screen.getByRole("link", { name: "docs" });
		expect(link.getAttribute("href")).toBe("https://example.com/Role");
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("rel")).toBe("noopener noreferrer");
	});

	it("links other entries' terms, longest first, never its own", async () => {
		const onLink = vi.fn();
		withClient(
			<GlossaryText
				text="Pulls **Entities** and attaches Roles from the RoleMap; the EnrichmentWorker"
				index={index}
				self="e1"
				onLink={onLink}
			/>,
		);
		const links = screen
			.getAllByRole("button")
			.map((b) => [b.textContent, b.dataset.glossaryLink]);
		expect(links).toEqual([
			["Entities", "e2"],
			["Roles", "e3"],
			["RoleMap", "e4"],
		]);
		await userEvent.click(screen.getByRole("button", { name: "RoleMap" }));
		expect(onLink).toHaveBeenCalledWith("e4");
	});

	it("no entry links inside code, fenced code or a link", () => {
		const { container } = withClient(
			<GlossaryText
				text={
					"Started by `startRole()` per Role, [Entity docs](https://example.com)\n\n```\nRoleMap\n```"
				}
				index={index}
				onLink={() => {}}
			/>,
		);
		expect(container.querySelector("code")?.textContent).toBe("startRole()");
		expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
			"Role",
		]);
	});
});

describe("GlossaryText's own href check", () => {
	afterEach(() => vi.restoreAllMocks());

	it("draws a link only for an absolute http(s) or mailto href, whatever the DOM it is given holds", async () => {
		const definition = await import("./definition");
		vi.spyOn(definition, "definitionDom").mockImplementation(() => {
			const div = document.createElement("div");
			div.innerHTML =
				'<p><a href="//evil.example/a">rel</a> <a href="javascript:alert(1)">js</a> <a href="/r/x">path</a> <a href="mailto:a@b.c">mail</a> <a href="https://ok.example/">ok</a></p>';
			return div;
		});
		withClient(<GlossaryText text="x" onLink={() => {}} />);
		expect(
			screen.getAllByRole("link").map((a) => a.getAttribute("href")),
		).toEqual(["mailto:a@b.c", "https://ok.example/"]);
		expect(screen.getByText(/rel js path/)).toBeTruthy();
	});
});

describe("GlossaryLine", () => {
	it("one line of plain text, its marks gone", () => {
		const { container } = render(
			<GlossaryLine text={"A **long** `line` [here](https://x.y)\nnext"} />,
		);
		const root = container.firstElementChild as HTMLElement;
		expect(root.textContent).toBe("A long line here");
		expect(root.children).toHaveLength(0);
	});
});

const FILE = "src/enrich/roles.ts";

/** GlossaryText on a page of review RV1 at `at`, with the PR's files. */
function show(
	text: string,
	at: string,
	onFile = () => {},
	extra: { commit?: string } = {},
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(reviewQuery().queryKey, {
		files: [{ path: FILE }],
	} as unknown as ReviewView);
	client.setQueryData(sessionQuery.queryKey, {
		patchsets: [{ number: 1, head: "1".repeat(40) }],
	} as unknown as SessionInfo);
	const root = createRootRoute({
		component: () => (
			<>
				<GlossaryText
					text={text}
					index={index}
					self="e1"
					onLink={() => {}}
					onFile={onFile}
					{...extra}
				/>
				<Outlet />
			</>
		),
	});
	const files = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/files",
		validateSearch: parseFilesSearch,
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([files]),
		history: createMemoryHistory({ initialEntries: [at] }),
		parseSearch,
		stringifySearch,
	});
	render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return router;
}

describe("file links in a definition", () => {
	it("path, path:line and path:start-end link to Files changed with a file icon; the link's name is the path", async () => {
		show(
			`Defined in \`${FILE}:12\`, see ${FILE}:3-9 and \`${FILE}\`.`,
			"/r/RV1/files",
		);
		const links = await screen.findAllByTestId("glossary-file-link");
		expect(links.map((l) => l.getAttribute("href"))).toEqual([
			"/r/RV1/files?path=src%2Fenrich%2Froles.ts&line=12&side=RIGHT",
			"/r/RV1/files?path=src%2Fenrich%2Froles.ts&line=3&side=RIGHT&end=9",
			"/r/RV1/files?path=src%2Fenrich%2Froles.ts",
		]);
		expect(
			screen.getByRole("link", { name: `${FILE}:12` }).querySelector("svg"),
		).toHaveProperty("ariaHidden", "true");
		// Code stays code inside its link; no entry link inside a file link
		// (roles is Role's plural).
		expect(links[0]?.querySelector("code")?.textContent).toBe(`${FILE}:12`);
		expect(screen.queryAllByRole("button")).toHaveLength(0);
	});

	it("following one navigates through the router (no head: the page keeps its comparison) and calls onFile", async () => {
		const onFile = vi.fn();
		const router = show(
			`\`${FILE}:12\``,
			"/r/RV1/files?ps=1&from=branch",
			onFile,
		);
		await userEvent.click(await screen.findByTestId("glossary-file-link"));
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({
				path: FILE,
				line: "12",
			}),
		);
		expect(onFile).toHaveBeenCalledOnce();
	});

	it("a Markdown link to a line links in any definition (CAR-267), a range with its end; a plain path:line too", async () => {
		show(
			`See [foldBook](${FILE}:12) and \`${FILE}:3\`, [range](${FILE}:4-9).`,
			"/r/RV1/files",
		);
		const links = await screen.findAllByTestId("glossary-file-link");
		const at = (lines: string) =>
			`/r/RV1/files?path=src%2Fenrich%2Froles.ts&${lines}`;
		expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
			["foldBook", at("line=12&side=RIGHT")],
			[`${FILE}:3`, at("line=3&side=RIGHT")],
			["range", at("line=4&side=RIGHT&end=9")],
		]);
		// Its own words don't hide where it goes.
		fireEvent.focus(links[0] as HTMLElement);
		expect((await screen.findByRole("tooltip")).textContent).toBe(`${FILE}:12`);
		expect(document.body.innerHTML).not.toMatch(/crb-ref\.invalid|moved=/);
	});

	it("a commit that is no commit id is ignored where the link is built", async () => {
		show(`[x](${FILE}:12)`, "/r/RV1/files", () => {}, {
			commit: "HEAD~1",
		});
		expect(
			(await screen.findByTestId("glossary-file-link")).getAttribute("href"),
		).toBe("/r/RV1/files?path=src%2Fenrich%2Froles.ts&line=12&side=RIGHT");
		cleanup();
		const oid = "b".repeat(40);
		show(`[x](${FILE}:12)`, "/r/RV1/files", () => {}, {
			commit: oid,
		});
		expect(
			(await screen.findByTestId("glossary-file-link")).getAttribute("href"),
		).toBe(
			`/r/RV1/files?path=src%2Fenrich%2Froles.ts&line=12&side=RIGHT&moved=true&commit=${oid}`,
		);
	});

	it("a path not in the PR stays plain code, and nothing links without a router", () => {
		show("`src/other.ts:4`", "/r/RV1/files");
		expect(screen.queryAllByTestId("glossary-file-link")).toHaveLength(0);
		cleanup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<GlossaryText text={`\`${FILE}:4\``} onLink={() => {}} />
			</QueryClientProvider>,
		);
		expect(screen.queryAllByTestId("glossary-file-link")).toHaveLength(0);
		expect(screen.getByText(`${FILE}:4`).localName).toBe("code");
	});
});
