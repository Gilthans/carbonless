import { reviewThread, threadComment } from "../test/fake-gh/scenario";
import { expect, test } from "./agent-ui";
import { expectNoPageOverflow, fileSection, openFiles } from "./files-ui";
import { GREEN, png, RED } from "./images";

/*
 * Ask agent on an image (CAR-165): the comment's composer turns into a
 * question with its box (or none), and the conversation follows the region
 * comments' bubble pattern.
 */

test.use({ crbServer: "own" });

const PNG = "img/logo.png";

test("asked on a box: the conversation is a bubble at it, closes to a badge and opens again; asked on none, it is in the file's list", async ({
	page,
	pr,
	agentCrb,
}) => {
	await pr({
		baseBinary: { [PNG]: png(200, 100, RED) },
		files: [
			{
				message: "recolor",
				files: {},
				binary: { [PNG]: png(200, 100, GREEN) },
			},
		],
	});
	const s = await agentCrb({
		scenario: {
			agent: { name: "Fake Agent", version: "9.9.9" },
			answers: [
				{ match: "What changed", text: "It is green now." },
				{ match: "How many", text: "Two files." },
			],
		},
	});
	await openFiles(page, s.url);
	const section = fileSection(page, PNG);
	await section.getByRole("button", { name: "Expand file" }).click();
	const stage = section.getByTestId("image-stage");
	await expect(stage).not.toHaveAttribute("aria-busy", "true");
	await section.getByTestId("image-comment").click();
	const box = await stage.boundingBox();
	if (!box) throw new Error("no stage");
	await page.mouse.move(box.x + 120, box.y + 20);
	await page.mouse.down();
	await page.mouse.move(box.x + 160, box.y + 50, { steps: 3 });
	await page.mouse.up();
	const bubble = section.getByTestId("image-bubble");
	const toAgent = section.getByTestId("new-thread-agent");
	// Off until the page knows the agent's on.
	await expect(toAgent).not.toHaveAttribute("aria-disabled", "true");
	await toAgent.click();
	const composer = section.getByTestId("agent-composer");
	await expect(bubble).toContainText("region 40×30, after");
	// Its box can still be taken away and drawn again.
	await composer
		.getByRole("textbox", { name: "Ask your agent" })
		.fill("What changed here?");
	await section.getByRole("button", { name: "Remove selection" }).click();
	await expect(section.getByTestId("pick-region")).toBeVisible();
	const again = await stage.boundingBox();
	if (!again) throw new Error("no stage");
	await page.mouse.move(again.x + 110, again.y + 10);
	await page.mouse.down();
	await page.mouse.move(again.x + 160, again.y + 50, { steps: 3 });
	await page.mouse.up();
	await expect(bubble).toContainText("region 50×40, after");
	await composer.getByTestId("agent-composer-ask").click();
	await expect(composer).toHaveCount(0);
	const card = bubble.getByTestId("agent-thread");
	await expect(card).toContainText("It is green now.");
	await expectNoPageOverflow(page);
	await bubble.getByTestId("image-bubble-close").click();
	await expect(card).toHaveCount(0);
	const badge = section.getByRole("button", {
		name: "Agent question on the after image",
	});
	await expect(badge).toBeFocused();
	await badge.click();
	await expect(card).toBeVisible();
	await expect(section.getByTestId("agent-thread")).toHaveCount(1);
	// Resolved, it is the file list's.
	await card.getByTestId("agent-resolve").click();
	await expect(bubble).toHaveCount(0);
	await expect(badge).toHaveCount(0);

	// Switched while picking: the question goes on picking, and back.
	await section.getByTestId("image-comment").click();
	await toAgent.click();
	const box2 = composer.getByRole("textbox", { name: "Ask your agent" });
	await expect(composer.getByTestId("pick-region")).toBeVisible();
	await expect(box2).not.toBeFocused();
	await expect(section.getByTestId("image-draw-layer")).toBeVisible();
	await composer.getByTestId("agent-composer-comment").click();
	await expect(
		section.getByTestId("new-thread").getByTestId("pick-region"),
	).toBeVisible();
	await toAgent.click();
	const last = await stage.boundingBox();
	if (!last) throw new Error("no stage");
	await page.mouse.move(last.x + 110, last.y + 10);
	await page.mouse.down();
	await page.mouse.move(last.x + 150, last.y + 40, { steps: 3 });
	await page.mouse.up();
	await expect(bubble).toContainText("region 40×30, after");
	await section.getByRole("button", { name: "Remove selection" }).click();
	// On the whole file: its text box picks that.
	await box2.click();
	await expect(section.getByTestId("pick-region")).toHaveCount(0);
	await box2.fill("How many files?");
	await composer.getByTestId("agent-composer-ask").click();
	await expect(composer).toHaveCount(0);
	await expect(bubble).toHaveCount(0);
	await section
		.getByRole("button", {
			name: /agent (thread|conversation|question)s? on this file/i,
		})
		.click();
	await expect(
		section.getByTestId("agent-thread").filter({ hasText: "How many files?" }),
	).toContainText("Two files.");
});

test("a question asked on a box while comments are hidden shows them again", async ({
	page,
	pr,
	agentCrb,
}) => {
	const p = await pr({
		baseBinary: { [PNG]: png(200, 100, RED) },
		files: [
			{
				message: "recolor",
				files: {},
				binary: { [PNG]: png(200, 100, GREEN) },
			},
		],
	});
	const head = p.repo.shas.at(-1) ?? "";
	p.editScenario((sc) => {
		const graph = sc.prs[p.number]?.graphql;
		if (!graph) throw new Error("no PR in the scenario");
		graph.reviewThreads = [
			reviewThread({ path: PNG, line: null, subjectType: "FILE" }, [
				threadComment({
					login: "rev1",
					text: "Before it",
					body: `Before it\n\n<!-- crb:v1 id=a region=new@${head}:10,10,30,20 -->`,
					commit: head,
				}),
			]),
		];
	});
	const s = await agentCrb({
		scenario: {
			agent: { name: "Fake Agent", version: "9.9.9" },
			answers: [{ text: "It is green now." }],
		},
	});
	await openFiles(page, s.url);
	const section = fileSection(page, PNG);
	await section.getByRole("button", { name: "Expand file" }).click();
	const stage = section.getByTestId("image-stage");
	await expect(stage).not.toHaveAttribute("aria-busy", "true");
	const bubble = section.getByTestId("image-bubble");
	await expect(bubble).toHaveCount(1);
	await section.getByTestId("image-comment").click();
	const box = await stage.boundingBox();
	if (!box) throw new Error("no stage");
	await page.mouse.move(box.x + 120, box.y + 40);
	await page.mouse.down();
	await page.mouse.move(box.x + 160, box.y + 80, { steps: 3 });
	await page.mouse.up();
	const toAgent = section.getByTestId("new-thread-agent");
	await expect(toAgent).not.toHaveAttribute("aria-disabled", "true");
	await toAgent.click();
	const composer = section.getByTestId("agent-composer");
	await composer
		.getByRole("textbox", { name: "Ask your agent" })
		.fill("What changed here?");
	const hide = section.getByTestId("image-hide-comments");
	await hide.click();
	await expect(hide).toHaveAttribute("aria-pressed", "true");
	await expect(bubble).toHaveCount(1);
	await composer.getByTestId("agent-composer-ask").click();
	await expect(hide).toHaveAttribute("aria-pressed", "false");
	await expect(bubble.filter({ hasText: "Before it" })).toBeVisible();
	await expect(bubble.getByTestId("agent-thread")).toContainText(
		"It is green now.",
	);
});
