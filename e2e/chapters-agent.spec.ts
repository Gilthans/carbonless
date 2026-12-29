import { AGENT_POLL_MS } from "../src/shared/agent";
import { expect, test } from "./agent-ui";
import { openFiles, progress } from "./files-ui";
import { installClock } from "./fixtures";
import { callTool, join } from "./mcp-tools";

/**
 * Review chapters, step 1 (CAR-536): an agent's split is stored through the
 * MCP. Nothing of it shows yet, but its first write starts patch set 1, as
 * a first mark does, and the page hears of that on its agent-status poll.
 */
const lines = (n: number, name: string) =>
	Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
const text = (ls: string[]) => `${ls.join("\n")}\n`;

const core = lines(20, "core");
const fixture = {
	base: { "src/core.ts": text(core) },
	files: [
		{
			message: "an edit and a new file",
			files: {
				"src/core.ts": text(core.map((l, i) => (i === 4 ? "core 5 v1" : l))),
				"src/new.ts": text(lines(3, "new")),
			},
		},
	],
};

test.describe("on crb's own serve", () => {
	// The agent joins crb's own server.
	test.use({ crbServer: "own" });

	test("an agent's first split starts patch set 1, and the page shows it without a reload, its progress unchanged", async ({
		page,
		pr,
		agentCrb,
	}) => {
		await installClock(page);
		const p = await pr(fixture);
		const s = await agentCrb();
		await openFiles(page, s.url, "Lines");
		const meter = progress(page);
		await expect(meter).toHaveAttribute(
			"aria-valuetext",
			/\b0 \/ 5 lines reviewed/,
		);
		const before = await meter.getAttribute("aria-valuetext");
		await expect(page.getByTestId("ps-dot-ps1")).toHaveCount(0);
		const { token, mcp } = await join(page, s.url);
		const read = await callTool(mcp, "chapters", { token });
		const head = (read.head as { commit: string }).commit;
		const check = await callTool(mcp, "set_chapters", {
			token,
			head,
			overview: "One edit, and the file it needs.",
			flow: [{ step: "Read the edit", chapter: "1" }],
			chapters: [
				{
					title: "The edit",
					intro: "Line 5 changes.",
					files: [{ path: "src/core.ts", whole: true }],
				},
				{
					title: "The new file",
					intro: "What the edit uses.",
					files: [{ path: "src/new.ts", whole: true }],
				},
			],
		});
		expect(check).toMatchObject({
			stored: true,
			lines: { placed: 5, total: 5 },
			unplaced: [],
		});
		// The next agent-status poll says the review moved: PS1 shows.
		await expect(async () => {
			await page.clock.fastForward(AGENT_POLL_MS);
			await expect(page.getByTestId("ps-dot-ps1")).toBeVisible({
				timeout: 2_000,
			});
		}).toPass();
		// The split marked nothing: the same counts, no line reviewed.
		await expect(meter).toHaveAttribute("aria-valuetext", before ?? "");
		await expect(page.locator("tr[data-reviewed]")).toHaveCount(0);
		const u = new URL(s.url);
		const id = u.pathname.split("/").at(-1);
		const view = (await (
			await fetch(`${u.origin}/api/r/${id}/review${u.search}`)
		).json()) as { progress: { lines: { total: number; reviewed: number } } };
		expect(view.progress.lines).toMatchObject({ total: 5, reviewed: 0 });
		// Nothing went to GitHub.
		expect(p.ghLog()).not.toMatch(/mutation|-X (POST|PATCH|PUT|DELETE)/);
	});
});
