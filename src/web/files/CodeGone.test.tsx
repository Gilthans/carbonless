// @vitest-environment jsdom
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewView, SessionInfo } from "../../shared/types";
import { parseSearch, stringifySearch } from "../search";
import { CodeGone } from "./CodeGone";
import { CommitNotice } from "./CommitNotice";

afterEach(cleanup);

const C = "a1b2".repeat(10);
const pr = { owner: "acme", repo: "widget", number: 12 } as SessionInfo["pr"];

async function link(search: string) {
	const root = createRootRoute();
	const files = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/files",
		component: () => <CodeGone pr={pr} commit={C} />,
	});
	const router = createRouter({
		routeTree: root.addChildren([files]),
		history: createMemoryHistory({ initialEntries: [`/r/x/files${search}`] }),
		parseSearch,
		stringifySearch,
	});
	render(<RouterProvider router={router} />);
	return (await screen.findByRole("link")).getAttribute("href");
}

describe("the way to a commit crb can't have", () => {
	it("is GitHub's link to the lines asked for", async () => {
		expect(await link("?path=src/a.ts&line=3&end=5")).toBe(
			`https://github.com/acme/widget/blob/${C}/src/a.ts#L3-L5`,
		);
	});

	it.each([
		["climbs", "?path=../../../../evil/repo&line=3"],
		["climbs inside", "?path=a/../../x&line=3"],
		["has a dot segment", "?path=a/./b&line=3"],
		["can't be encoded", `?path=${encodeURIComponent('"a\\ud800"')}&line=3`],
		["isn't there", ""],
	])("is the commit's page for a path that %s", async (_, search) => {
		expect(await link(search)).toBe(
			`https://github.com/acme/widget/commit/${C}`,
		);
	});
});

describe("a commit that isn't the PR's", () => {
	const show = (commit: ReviewView["commit"]) => {
		render(<CommitNotice pr={pr} commit={commit} />);
		return screen.queryByTestId("commit-notice");
	};

	it("is said to be another's, or not known; nothing for the PR's own", () => {
		expect(show({ oid: C, of: false, older: false })).toHaveTextContent(
			"a1b2a1b isn't a commit of #12",
		);
		cleanup();
		expect(show({ oid: C, of: null, older: false })).toHaveTextContent(
			"Couldn't check that a1b2a1b is a commit of #12",
		);
		cleanup();
		expect(show({ oid: C, of: true, older: true })).toBeNull();
		cleanup();
		expect(show(undefined)).toBeNull();
	});
});
