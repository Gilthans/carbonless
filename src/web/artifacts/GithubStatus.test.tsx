// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { type GithubArtifactsState, isSafeLabel } from "../../shared/artifacts";
import { GithubMark, GithubStatus, githubHasNews } from "./GithubStatus";
import { artifactSectionsShown } from "./useArtifactFiles";

afterEach(cleanup);

const github = (
	over: Partial<GithubArtifactsState> = {},
): GithubArtifactsState => ({
	state: "ok",
	busy: false,
	error: null,
	url: "https://github.com/acme/widget/pull/7",
	skipped: [],
	...over,
});

describe("GithubStatus (CAR-575)", () => {
	it("a first read under way shows a named spinner and aria-busy, never 'none'", () => {
		render(<GithubStatus github={github({ state: "pending", busy: true })} />);
		expect(
			screen.getByRole("status", { name: "Importing GitHub artifacts" }),
		).toBeTruthy();
		expect(
			screen.getByTestId("github-artifacts-status").getAttribute("aria-busy"),
		).toBe("true");
		expect(screen.queryByText(/no .*artifacts|none/i)).toBeNull();
	});

	it("an answer with nothing to say renders nothing (the section is the page's)", () => {
		const { container } = render(<GithubStatus github={github()} />);
		expect(container.innerHTML).toBe("");
		const gone = render(
			<GithubStatus github={github({ state: "unavailable" })} />,
		);
		expect(gone.container.innerHTML).toBe("");
	});

	it("a failed read is its own quiet icon, with why", () => {
		render(
			<GithubStatus github={github({ state: "error", error: "HTTP 502" })} />,
		);
		expect(
			screen.getByRole("img", {
				name: "GitHub artifacts couldn't be read: HTTP 502",
			}),
		).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("skipped artifacts are listed with why, and their text from GitHub stays text", () => {
		render(
			<GithubStatus
				github={github({
					skipped: [
						{
							name: "<img src=x onerror=alert(1)>",
							creator: "evil<b>",
							number: 3,
							reason: "Over 5 MiB",
						},
					],
				})}
			/>,
		);
		const row = screen.getByTestId("github-artifacts-skipped");
		expect(row.textContent).toContain("evil<b>/<img src=x onerror=alert(1)>");
		expect(row.textContent).toContain("Over 5 MiB");
		// Escaped: no element was made from it.
		expect(row.querySelector("img, b")).toBeNull();
		expect(
			screen.getByRole("img", { name: "Not imported: Over 5 MiB" }),
		).toBeTruthy();
	});

	it("skipped text from GitHub is shown without control or bidi characters, and cut short", () => {
		render(
			<GithubStatus
				github={github({
					skipped: [
						{
							name: `evil\u202egnp.exe${"y".repeat(300)}`,
							creator: "bo\u0000t\u2066",
							number: 4,
							reason: "Over 5 MiB",
						},
					],
				})}
			/>,
		);
		const text =
			screen.getByTestId("github-artifacts-skipped").textContent ?? "";
		expect(isSafeLabel(text, 1000)).toBe(true);
		expect(text).toContain("bot/evilgnp.exe");
		// Cut: the name is far shorter than what GitHub sent.
		expect(text.length).toBeLessThan(250);
		expect(text).toContain("…");
	});

	it("a list-level row has no name, only its reason", () => {
		render(
			<GithubStatus
				github={github({
					skipped: [
						{ name: "", creator: "", number: 0, reason: "More than 100" },
					],
				})}
			/>,
		);
		expect(screen.getByTestId("github-artifacts-skipped").textContent).toBe(
			"More than 100",
		);
	});

	it("has news when pending, failed or skipped, not when ok, unavailable or unknown", () => {
		expect(githubHasNews(undefined)).toBe(false);
		expect(githubHasNews(github())).toBe(false);
		expect(githubHasNews(github({ state: "unavailable" }))).toBe(false);
		expect(githubHasNews(github({ state: "pending" }))).toBe(true);
		expect(githubHasNews(github({ state: "error" }))).toBe(true);
		expect(
			githubHasNews(
				github({
					skipped: [{ name: "a", creator: "b", number: 1, reason: "x" }],
				}),
			),
		).toBe(true);
	});

	it("the section shows for GitHub's news even with no artifacts and Advanced off", () => {
		const none = { count: 0, pending: false, failed: false, advanced: false };
		expect(artifactSectionsShown(none)).toBe(false);
		expect(artifactSectionsShown({ ...none, github: true })).toBe(true);
	});
});

describe("GithubMark", () => {
	it("links to GitHub, named in its tooltip", () => {
		render(
			<GithubMark
				label="From GitHub: octo, version 2"
				url="https://github.com/acme/widget/pull/7/artifacts/3"
			/>,
		);
		const link = screen.getByRole("link", {
			name: "From GitHub: octo, version 2",
		});
		expect(link.getAttribute("href")).toBe(
			"https://github.com/acme/widget/pull/7/artifacts/3",
		);
		expect(link.getAttribute("rel")).toContain("noopener");
	});

	it.each([
		"javascript:alert(1)",
		"data:text/html,<script>1</script>",
		"",
		null,
	])("a link that is not http(s) (%j) is a plain icon, never a link", (url) => {
		render(<GithubMark label="From GitHub: octo, version 1" url={url} />);
		expect(screen.queryByRole("link")).toBeNull();
		expect(
			screen.getByRole("img", { name: "From GitHub: octo, version 1" }),
		).toBeTruthy();
	});
});
