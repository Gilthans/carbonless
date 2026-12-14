// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionInfo } from "../../shared/types";
import { sessionQuery } from "../api";
import { ViewerAvatar } from "./people";

afterEach(cleanup);

function show(session?: Partial<SessionInfo>) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false, enabled: false } },
	});
	if (session)
		client.setQueryData(sessionQuery.queryKey, session as SessionInfo);
	render(
		<QueryClientProvider client={client}>
			<ViewerAvatar />
		</QueryClientProvider>,
	);
}

describe("ViewerAvatar (CAR-529)", () => {
	it("shows the viewer's GitHub avatar from the session", () => {
		show({ viewer: "octo", viewerAvatarUrl: "https://avatars.example/octo" });
		expect(screen.getByTestId("avatar").getAttribute("src")).toBe(
			"https://avatars.example/octo",
		);
		expect(screen.queryByTestId("avatar-fallback")).toBeNull();
	});

	it("falls back to their initial when the image fails", () => {
		show({ viewer: "octo", viewerAvatarUrl: "https://avatars.example/octo" });
		fireEvent.error(screen.getByTestId("avatar"));
		expect(screen.queryByTestId("avatar")).toBeNull();
		expect(screen.getByTestId("avatar-fallback").dataset.initial).toBe("O");
	});

	it("their initial while no avatar is known; a placeholder before the session", () => {
		show({ viewer: "octo" });
		expect(screen.queryByTestId("avatar")).toBeNull();
		expect(screen.getByTestId("avatar-fallback").dataset.initial).toBe("O");
		cleanup();
		show();
		expect(screen.getByTestId("avatar-fallback").dataset.initial).toBe("Y");
	});

	it("refuses an avatar URL that isn't http(s)", () => {
		show({ viewer: "octo", viewerAvatarUrl: "javascript:alert(1)" });
		expect(screen.queryByTestId("avatar")).toBeNull();
		expect(screen.getByTestId("avatar-fallback")).toBeTruthy();
	});
});
