// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UploadButton } from "./UploadButton";

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

function setup(answer: () => Response) {
	const calls: { url: string; init?: RequestInit }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return answer();
		}),
	);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<UploadButton />
		</QueryClientProvider>,
	);
	return { calls, user: userEvent.setup() };
}

const png = () =>
	new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "shot.png", {
		type: "image/png",
	});

describe("UploadButton", () => {
	it("attaches a picked file at its name on the chosen side", async () => {
		const { calls, user } = setup(() => json({ id: "v" }));
		await user.click(
			screen.getByRole("button", { name: "Upload Review Artifact" }),
		);
		const dialog = screen.getByRole("dialog", {
			name: "Upload Review Artifact",
		});
		await user.upload(within(dialog).getByLabelText("File"), png());
		expect(
			(within(dialog).getByLabelText("Path") as HTMLInputElement).value,
		).toBe("shot.png");
		await user.click(within(dialog).getByRole("radio", { name: "Base" }));
		await user.click(within(dialog).getByRole("button", { name: "Upload" }));
		const post = calls.find((c) => c.init?.method === "POST");
		expect(post?.url).toBe("/api/artifacts");
		const form = post?.init?.body as FormData;
		expect(form.get("side")).toBe("base");
		expect(form.get("path")).toBe("shot.png");
		expect((form.get("file") as File).size).toBe(8);
	});

	it("refuses an unsafe path before asking the server", async () => {
		const { calls, user } = setup(() => json({ id: "v" }));
		await user.click(
			screen.getByRole("button", { name: "Upload Review Artifact" }),
		);
		const dialog = screen.getByRole("dialog", {
			name: "Upload Review Artifact",
		});
		await user.upload(within(dialog).getByLabelText("File"), png());
		const path = within(dialog).getByLabelText("Path");
		await user.clear(path);
		await user.type(path, "../etc/passwd");
		expect(within(dialog).getByRole("alert").textContent).toMatch(
			/unsafe path/i,
		);
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Upload",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(calls).toHaveLength(0);
	});

	it("shows the server's refusal inline", async () => {
		const { user } = setup(() =>
			json({ error: "Not a file type artifacts take" }, 415),
		);
		await user.click(
			screen.getByRole("button", { name: "Upload Review Artifact" }),
		);
		const dialog = screen.getByRole("dialog", {
			name: "Upload Review Artifact",
		});
		await user.upload(within(dialog).getByLabelText("File"), png());
		await user.click(within(dialog).getByRole("button", { name: "Upload" }));
		expect((await within(dialog).findByRole("alert")).textContent).toContain(
			"Not a file type artifacts take",
		);
	});
});
