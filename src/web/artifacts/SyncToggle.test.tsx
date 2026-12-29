// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactSync } from "../../shared/artifacts";
import { response } from "./fixture";
import { SyncToggle, syncLook } from "./SyncToggle";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const sync = (over: Partial<ArtifactSync> = {}): ArtifactSync =>
	({
		path: "notes.md",
		name: null,
		number: null,
		state: "off",
		...over,
	}) as ArtifactSync;

const look = (s: ArtifactSync | undefined, over = {}) =>
	syncLook({
		sync: s,
		imported: false,
		writable: true,
		turning: null,
		refused: null,
		...over,
	});

describe("syncLook (CAR-613)", () => {
	it("shows exactly one of off, on, pushing and failed", () => {
		expect(look(sync())).toMatchObject({
			state: "off",
			label: "Sync to GitHub: off",
			tone: "text-faint",
			click: "on",
		});
		expect(look(sync({ state: "ok", name: "notes.md" }))).toMatchObject({
			state: "on",
			label: 'Synced to GitHub as "notes.md"',
			tone: "text-accent",
			click: "off",
		});
		expect(look(sync({ state: "pushing" }))).toMatchObject({
			state: "pushing",
			icon: "spinner",
			click: "off",
		});
		expect(
			look(
				sync({
					state: "failed",
					reason: "No write access to the PR's artifacts",
					retrying: false,
				} as Partial<ArtifactSync>),
			),
		).toMatchObject({
			state: "failed",
			label: "Sync to GitHub failed: No write access to the PR's artifacts",
			tone: "text-bad",
		});
		// Tried again on its own: pending yellow, not failing red.
		expect(
			look(
				sync({
					state: "failed",
					reason: "GitHub is unavailable",
					retrying: true,
				} as Partial<ArtifactSync>),
			).tone,
		).toBe("text-warn");
	});

	it("changed on GitHub is its own state, never 'in sync'", () => {
		expect(look(sync({ state: "changed", name: "notes.md" }))).toMatchObject({
			state: "changed",
			label: 'Changed on GitHub as "notes.md": kept until your next version',
			tone: "text-warn",
			click: "off",
		});
	});

	it("an agent's newer version, never sent, is said on an in-sync toggle", () => {
		expect(
			look(sync({ state: "ok", name: "notes.md", agentNewer: true })).label,
		).toBe(
			"Synced to GitHub as \"notes.md\"; your agent's newer version isn't sent",
		);
	});

	it("an import is on and locked; a file that can't sync says why, disabled", () => {
		expect(look(undefined, { imported: true })).toMatchObject({
			state: "locked",
			label: "From GitHub: always synced",
			click: null,
		});
		expect(
			look(
				sync({
					state: "unsupported",
					reason: "Only Markdown syncs to GitHub",
				} as Partial<ArtifactSync>),
			),
		).toMatchObject({
			state: "unsupported",
			label: "Can't sync: Only Markdown syncs to GitHub",
			click: null,
		});
		expect(look(sync(), { writable: false })).toMatchObject({
			state: "read-only",
			click: null,
		});
		expect(look(undefined)).toMatchObject({ state: "other", click: null });
	});

	it("a toggle under way is the spinner; a refused one says why", () => {
		expect(look(sync(), { turning: true })).toMatchObject({
			icon: "spinner",
			click: null,
		});
		expect(
			look(sync(), { refused: "Name has no letter or digit" }),
		).toMatchObject({
			state: "failed",
			label: "Couldn't sync: Name has no letter or digit",
			click: "on",
		});
	});

	it("a name from the server is text, with no control or bidi character", () => {
		const l = look(sync({ state: "ok", name: "a\u202Eb<img>.md" }));
		expect(l.label).toBe('Synced to GitHub as "ab<img>.md"');
	});
});

describe("SyncToggle", () => {
	function setup(s: ArtifactSync | undefined, imported = false) {
		const calls: { url: string; body: unknown }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string, init?: RequestInit) => {
				calls.push({
					url: String(input),
					body: init?.body ? JSON.parse(String(init.body)) : null,
				});
				return new Response(JSON.stringify(response()), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		const client = new QueryClient({
			defaultOptions: {
				queries: { retry: false },
				mutations: { retry: false },
			},
		});
		render(
			<QueryClientProvider client={client}>
				<SyncToggle sync={s} imported={imported} writable />
			</QueryClientProvider>,
		);
		return { calls, user: userEvent.setup() };
	}
	const posts = (calls: { url: string }[]) =>
		calls.filter((c) => c.url.endsWith("/artifacts/sync"));

	it("off: a click asks first; Cancel (or Escape) sends nothing", async () => {
		const { calls, user } = setup(sync());
		const toggle = screen.getByTestId("artifact-sync");
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		await user.click(toggle);
		const dialog = screen.getByTestId("artifact-sync-confirm");
		expect(dialog.textContent).toContain(
			"Everyone who can see the PR will see this file.",
		);
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByTestId("artifact-sync-confirm")).toBeNull();
		await user.click(toggle);
		await user.keyboard("{Escape}");
		expect(screen.queryByTestId("artifact-sync-confirm")).toBeNull();
		expect(posts(calls)).toEqual([]);
	});

	it("off: confirming turns it on, with the path", async () => {
		const { calls, user } = setup(sync());
		await user.click(screen.getByTestId("artifact-sync"));
		await user.click(screen.getByTestId("artifact-sync-yes"));
		await vi.waitFor(() =>
			expect(posts(calls)).toEqual([
				expect.objectContaining({ body: { path: "notes.md", on: true } }),
			]),
		);
	});

	it("on: a click turns it off with no confirm", async () => {
		const { calls, user } = setup(sync({ state: "ok", name: "notes.md" }));
		const toggle = screen.getByTestId("artifact-sync");
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		await user.click(toggle);
		expect(screen.queryByTestId("artifact-sync-confirm")).toBeNull();
		await vi.waitFor(() =>
			expect(posts(calls)).toEqual([
				expect.objectContaining({ body: { path: "notes.md", on: false } }),
			]),
		);
	});

	it("a refused toggle's message goes once the state changes", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ error: "Name has no letter or digit" }),
						{
							status: 400,
							headers: { "content-type": "application/json" },
						},
					),
			),
		);
		const client = new QueryClient({
			defaultOptions: { mutations: { retry: false } },
		});
		const view = (s: ArtifactSync) => (
			<QueryClientProvider client={client}>
				<SyncToggle sync={s} imported={false} writable />
			</QueryClientProvider>
		);
		const { rerender } = render(view(sync()));
		const user = userEvent.setup();
		await user.click(screen.getByTestId("artifact-sync"));
		await user.click(screen.getByTestId("artifact-sync-yes"));
		const toggle = screen.getByTestId("artifact-sync");
		await vi.waitFor(() =>
			expect(toggle.getAttribute("data-state")).toBe("failed"),
		);
		rerender(view(sync({ state: "ok", name: "notes.md" })));
		await vi.waitFor(() =>
			expect(toggle.getAttribute("data-state")).toBe("on"),
		);
	});

	it("locked or disabled: a click does nothing", async () => {
		const { calls, user } = setup(undefined, true);
		const toggle = screen.getByTestId("artifact-sync");
		expect(toggle.getAttribute("aria-disabled")).toBe("true");
		await user.click(toggle);
		expect(screen.queryByTestId("artifact-sync-confirm")).toBeNull();
		expect(posts(calls)).toEqual([]);
	});
});
