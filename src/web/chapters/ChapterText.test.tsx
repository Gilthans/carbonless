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
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { TextOf } from "../../shared/chapters";
import type { GlossaryEntry } from "../../shared/glossary";
import type { ReviewView, SessionInfo } from "../../shared/types";
import { reviewQuery, sessionQuery } from "../api";
import { parseFilesSearch } from "../files/landing";
import { GLOSSARY_KEY, type GlossaryAnswer } from "../glossary/api";
import { parseSearch, stringifySearch } from "../search";
import { ChapterText } from "./ChapterText";

afterEach(cleanup);

const FILE = "src/a.ts";
const OLD_HEAD = "a".repeat(40);

const entry: GlossaryEntry = {
	id: "e1",
	term: "Ledger",
	synonyms: [],
	definition: "",
	by: "human",
	books: [],
};

const ai = (text: string): TextOf => ({ text, by: "ai", patchset: 1 });

/** ChapterText on a Files changed page of review RV1, with the PR's files and a glossary. */
function show(text: TextOf, commit?: string) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(reviewQuery().queryKey, {
		files: [{ path: FILE }, { path: "src/b.ts" }],
	} as unknown as ReviewView);
	client.setQueryData(sessionQuery.queryKey, {
		patchsets: [{ number: 1, head: "1".repeat(40) }],
	} as unknown as SessionInfo);
	client.setQueryData(GLOSSARY_KEY, {
		entries: [entry],
	} as unknown as GlossaryAnswer);
	const root = createRootRoute({
		component: () => (
			<>
				<ChapterText text={text} commit={commit} />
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
		history: createMemoryHistory({ initialEntries: ["/r/RV1/files"] }),
		parseSearch,
		stringifySearch,
	});
	const view = render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return { router, container: view.container };
}

const fileLinks = () => screen.queryAllByTestId("glossary-file-link");

describe("ChapterText", () => {
	it("a Markdown link to path:line is a code link labelled with its text, followed through the router", async () => {
		const { router } = show(ai(`Start at [foldBook](${FILE}:12).`));
		const link = await screen.findByRole("link", { name: "foldBook" });
		expect(link.getAttribute("href")).toBe(
			"/r/RV1/files?path=src%2Fa.ts&line=12&side=RIGHT",
		);
		await userEvent.click(link);
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({
				path: FILE,
				line: "12",
				side: "RIGHT",
			}),
		);
	});

	it("a range carries its end", async () => {
		show(ai(`[the loop](${FILE}:12-20)`));
		const link = await screen.findByRole("link", { name: "the loop" });
		expect(link.getAttribute("href")).toBe(
			"/r/RV1/files?path=src%2Fa.ts&line=12&side=RIGHT&end=20",
		);
	});

	it("a link to a path not in the diff is text", async () => {
		show(ai("[gone](src/gone.ts:3) and [ext](https://example.com/x)"));
		expect(await screen.findByText(/gone/)).toBeTruthy();
		expect(fileLinks()).toHaveLength(0);
		expect(
			screen.getByRole("link", { name: "ext" }).getAttribute("target"),
		).toBe("_blank");
	});

	it("with commit, a code link opens as a line from another commit", async () => {
		const { router } = show(ai(`[foldBook](${FILE}:12)`), OLD_HEAD);
		const link = await screen.findByRole("link", { name: "foldBook" });
		expect(link.getAttribute("href")).toBe(
			`/r/RV1/files?path=src%2Fa.ts&line=12&side=RIGHT&moved=true&commit=${OLD_HEAD}`,
		);
		await userEvent.click(link);
		await waitFor(() =>
			expect(router.state.location.search).toMatchObject({
				path: FILE,
				commit: OLD_HEAD,
			}),
		);
	});

	it("a commit that is no commit id is ignored", async () => {
		show(ai(`[foldBook](${FILE}:12)`), "HEAD~1");
		const link = await screen.findByRole("link", { name: "foldBook" });
		expect(link.getAttribute("href")).toBe(
			"/r/RV1/files?path=src%2Fa.ts&line=12&side=RIGHT",
		);
		expect(screen.queryByTestId("chapter-text-patchset")).toBeNull();
	});

	it("a term of the glossary is a term link", async () => {
		show(ai("The Ledger keeps totals."));
		expect(
			(await screen.findByRole("button", { name: "Ledger" })).getAttribute(
				"data-glossary-link",
			),
		).toBe("e1");
	});

	it("the agent's mark shows for the agent's text, PS n only with commit", async () => {
		show(ai("text"));
		expect(await screen.findByTestId("glossary-agent-mark")).toBeTruthy();
		expect(screen.queryByTestId("chapter-text-patchset")).toBeNull();
		cleanup();
		show({ text: "text", by: "human", patchset: 1 });
		await screen.findByText("text");
		expect(screen.queryByTestId("glossary-agent-mark")).toBeNull();
		cleanup();
		show(ai("text"), OLD_HEAD);
		const chip = await screen.findByTestId("chapter-text-patchset");
		expect(chip.textContent).toBe("PS 1");
		// Named, and focusable for its tooltip (keyboard and touch).
		expect(screen.getByRole("img", { name: "Written on patch set 1" })).toBe(
			chip,
		);
		expect(chip.tabIndex).toBe(0);
	});

	it("untrusted text: nothing runs, no address or attribute of it survives", async () => {
		const { container } = show(
			ai(
				[
					"[js](javascript:alert(1)) [data](data:text/html,x) [rel](./x)",
					'<img src=x onerror="alert(2)"> <script>alert(3)</script>',
					'<a href="javascript:alert(4)" onclick="alert(5)" style="x" data-crb-ref=\'{"path":"src/a.ts"}\'>raw</a>',
					'<div title="t" class="fixed inset-0" id="x">styled</div>',
					`[<b onmouseover="alert(6)">bold</b>](${FILE}:2) [![pic](${FILE}:1)](${FILE}:3)`,
					"[a](https://crb-ref.invalid/00/0)",
					// Raw-text containers: none may show the placeholder address.
					...[
						"textarea",
						"title",
						"style",
						"script",
						"xmp",
						"noscript",
						"iframe",
						"noembed",
						"noframes",
						"select",
						// A word first, so the container is inline and the link
						// inside it is rendered (the form that leaked).
					].map((tag) => `in <${tag}>[in ${tag}](${FILE}:4)</${tag}>`),
					`in <!-- [in a comment](${FILE}:4) -->`,
					`in <plaintext>[in plaintext](${FILE}:4)`,
				].join("\n\n"),
			),
		);
		await screen.findByText(/styled/);
		const html = container.innerHTML;
		expect(html).not.toMatch(
			/<script|<img|onerror|onclick|onmouseover|javascript:|data:|crb-ref\.invalid|id="x"|inset-0/i,
		);
		// Only the page's own icons carry a style.
		expect(container.querySelectorAll("[style]:not(svg)")).toHaveLength(0);
		// Only checked links: the named ones, with the router's hrefs (a
		// container the parser reads as markup may hold one to line 4).
		const hrefs = fileLinks().map((l) => l.getAttribute("href"));
		expect(hrefs.slice(0, 2)).toEqual([
			"/r/RV1/files?path=src%2Fa.ts&line=2&side=RIGHT",
			"/r/RV1/files?path=src%2Fa.ts&line=3&side=RIGHT",
		]);
		for (const href of hrefs.slice(2)) {
			expect(href).toBe("/r/RV1/files?path=src%2Fa.ts&line=4&side=RIGHT");
		}
		expect(container.querySelectorAll("a").length).toBe(hrefs.length);
	});

	it("a title-like line and bidi characters stay inside the text, isolated from the page's words", async () => {
		const { container } = show(
			ai("# Heading\n\nabc\u202edef\u200b\n\nlast line"),
			OLD_HEAD,
		);
		await screen.findByText(/last line/);
		expect(container.querySelector("h1, h2, h3, h4, h5, h6")).toBeNull();
		const text = container.querySelector("[class*='unicode-bidi']");
		expect(text?.textContent).toContain("abc\u202edef\u200b");
		expect(text?.textContent).not.toContain("PS 1");
		// The patch set's words sit outside the isolated text.
		expect(text?.contains(screen.getByTestId("chapter-text-patchset"))).toBe(
			false,
		);
	});
});
