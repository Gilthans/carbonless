import { bar, expect, test } from "./agent-ui";
import { fileSection, openFiles } from "./files-ui";

// Its own crb serve: the agent config, its fake ACP env and checkouts.
test.use({ crbServer: "own" });

/*
 * Ask agent on a Table row (CAR-516): a row's number picks the whole row,
 * a multi-line record every line of it, and the question is asked on them.
 */

const CSV = "data/items.csv";
const BASE = "id,note\n1,a\n2,b\n3,c\n";
const HEAD = 'id,note\n1,a\n2,"two\nlines"\n3,c\n';

test("Ask agent from a row's number asks on the whole row: a two-line record's both lines", async ({
	page,
	pr,
	agentCrb,
	isMobile,
}) => {
	await pr({
		base: { [CSV]: BASE },
		files: [{ message: "note", files: { [CSV]: HEAD } }],
	});
	const s = await agentCrb({
		scenario: { agent: { name: "Fake Agent", version: "9.9.9" }, answers: [] },
	});
	const asks: string[] = [];
	page.on("request", (r) => {
		if (
			r.method() === "POST" &&
			/\/agent\/threads$/.test(new URL(r.url()).pathname)
		) {
			asks.push(r.postData() ?? "");
		}
	});
	await openFiles(page, s.url);
	const section = fileSection(page, CSV);
	const expand = section.getByRole("button", { name: "Expand file" });
	if (await expand.isVisible()) await expand.click();
	await expect(section).toHaveAttribute("data-renderer", "table");
	// Row 2 is new lines 3 and 4: its ↳ picks both.
	const cont = section
		.locator('[data-testid="diff-line"][data-new-no="4"]')
		.locator('td[data-testid="new"]');
	await expect(cont).toHaveText("↳", { timeout: 30_000 });
	if (isMobile) await cont.tap();
	else await cont.click();
	await expect(section.locator("tr[data-picked]")).toHaveCount(2);
	await bar(page).getByRole("button", { name: "Ask agent" }).click();
	const composer = section.getByTestId("agent-composer");
	const box = composer.getByRole("textbox", { name: "Ask your agent" });
	await box.fill("Why two lines?");
	await composer.getByTestId("agent-composer-ask").click();
	await expect(
		section.getByTestId("agent-thread").filter({ hasText: "Why two lines?" }),
	).toHaveCount(1);
	expect(asks).toHaveLength(1);
	expect(JSON.parse(asks[0] ?? "{}")).toMatchObject({
		text: "Why two lines?",
		span: { path: CSV, startLine: 3, line: 4, side: "RIGHT" },
	});
});
