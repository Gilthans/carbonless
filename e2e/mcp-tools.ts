/**
 * An agent's MCP calls in e2e tests: crb's /mcp for a review, a tool call
 * over plain JSON-RPC, and a session that joins with the page's Approve.
 */
import type { Page } from "@playwright/test";
import { AGENT_POLL_MS } from "../src/shared/agent";
import { expect } from "./agent-ui";

/** The review's /mcp endpoint, with its access key when it has one. */
function mcpUrl(reviewUrl: string): string {
	const u = new URL(reviewUrl);
	const key = u.searchParams.get("key");
	return `${u.origin}/mcp${key ? `?${new URLSearchParams({ key })}` : ""}`;
}

/** A JSON-RPC result from a JSON or an SSE (`data: …`) answer. */
async function rpcResult(response: Response): Promise<unknown> {
	const body = await response.text();
	if (!response.ok) throw new Error(`/mcp ${response.status}: ${body}`);
	const json = (response.headers.get("content-type") ?? "").includes(
		"text/event-stream",
	)
		? body
				.split("\n")
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trim())
				.at(-1)
		: body;
	const message = JSON.parse(json ?? "null") as {
		result?: unknown;
		error?: { message: string };
	};
	if (message.error) throw new Error(message.error.message);
	return message.result;
}

/** Calls MCP tool `name` (agent-join.spec.ts's) and returns its result as JSON. */
export async function callTool(
	url: string,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const post = (body: unknown) =>
		fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify(body),
		});
	await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "e2e", version: "0" },
			},
		}),
	);
	const result = (await rpcResult(
		await post({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	)) as {
		structuredContent?: Record<string, unknown>;
		content?: Array<{ type: string; text?: string }>;
		isError?: boolean;
	};
	if (result.isError) {
		throw new Error(result.content?.map((c) => c.text).join("\n"));
	}
	if (result.structuredContent) return result.structuredContent;
	const body = result.content?.find((c) => c.type === "text")?.text ?? "{}";
	return JSON.parse(body) as Record<string, unknown>;
}

/** A session asks to join, the page approves it: its token. */
export async function join(page: Page, reviewUrl: string) {
	const mcp = mcpUrl(reviewUrl);
	const u = new URL(reviewUrl);
	const review = `${u.origin}${u.pathname}`;
	const session = { name: "e2e layout session", machine: "devbox" };
	const asked = await callTool(mcp, "attach", {
		review,
		...session,
		harness: "e2e 1.0",
	});
	expect(asked.state).toBe("pending");
	// The page hears of the request on its agent-status poll.
	const approve = page
		.getByRole("region", { name: "Join request" })
		.getByRole("button", { name: "Approve" });
	await expect(async () => {
		if (!(await approve.isVisible())) {
			await page.clock.fastForward(AGENT_POLL_MS);
		}
		await expect(approve).toBeVisible({ timeout: 2_000 });
	}).toPass();
	await approve.click();
	const approved = await callTool(mcp, "attach", {
		review,
		...session,
		request: String(asked.request),
	});
	expect(approved.state).toBe("approved");
	return { token: String(approved.token), mcp };
}
