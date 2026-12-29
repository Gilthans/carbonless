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
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { GALLERY_TEXT } from "../../shared/preset/marker";
import type { PresetInfo, SessionInfo } from "../../shared/types";
import { presetQuery } from "../api";
import { PresetStamp } from "./PresetStamp";

const preset: PresetInfo = {
	name: "carried-lines-tick",
	state: "applied",
	commit: "1a2b3c4",
	appliedAt: Date.parse("2026-12-01T10:00:00Z"),
	patchsets: { applied: 3, of: 3 },
	changed: false,
	updated: false,
	dropped: [],
	error: null,
	otherReviewers: false,
	actions: true,
	replacedBy: null,
};

afterEach(cleanup);

async function show(p: PresetInfo) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	client.setQueryData(presetQuery.queryKey, p);
	const session = {
		viewer: "dan",
		patchsets: [],
		preset: p,
	} as unknown as SessionInfo;
	const root = createRootRoute();
	const files = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/files",
		component: () => <PresetStamp session={session} />,
	});
	const review = createRoute({
		getParentRoute: () => root,
		path: "/r/$id/overview",
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([files, review]),
		history: createMemoryHistory({ initialEntries: ["/r/abc/files"] }),
	});
	render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return screen.findByTestId("preset-stamp");
}

describe("PresetStamp", () => {
	it("its tooltip is the banner's sentence, the case in gray below it (the owner, 2026-12-08)", async () => {
		const stamp = await show(preset);
		expect(stamp.getAttribute("aria-label")).toBe(GALLERY_TEXT);
		expect(stamp.getAttribute("href")).toBe("/r/abc/overview");
		await userEvent.setup().tab();
		expect(document.activeElement).toBe(stamp);
		// aria-hidden: the stamp's label already says it (describe={false}).
		const tip = await screen.findByRole("tooltip", { hidden: true });
		await waitFor(() => expect(tip.hidden).toBe(false));
		expect(tip.textContent).toContain(GALLERY_TEXT);
		expect(tip.textContent).not.toContain("Pre-made marks");
		const name = within(tip).getByTestId("preset-case");
		expect(name.textContent).toBe("carried-lines-tick");
		expect(name.className).toContain("text-muted");
		// Last, on its own line.
		expect(tip.textContent?.endsWith("carried-lines-tick")).toBe(true);
	});

	it("renders a hostile case name as text", async () => {
		const stamp = await show({
			...preset,
			name: "<img src=x onerror=alert(1)>",
		});
		await userEvent.setup().tab();
		expect(document.activeElement).toBe(stamp);
		// aria-hidden: the stamp's label already says it (describe={false}).
		const tip = await screen.findByRole("tooltip", { hidden: true });
		await waitFor(() => expect(tip.hidden).toBe(false));
		expect(within(tip).getByTestId("preset-case").textContent).toBe(
			"<img src=x onerror=alert(1)>",
		);
		expect(document.querySelector("img")).toBeNull();
	});
});
