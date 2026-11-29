import type { Page } from "@playwright/test";
import carriedLinesTick from "../scripts/gallery/cases/carried-lines-tick";
import { fileSection, openFiles, progress } from "./files-ui";
import { expect, test } from "./fixtures";
import { buildCase } from "./preset-case";

/*
 * Preset cases (CAR-334): the gallery's case description, built against the
 * fake gh with its marks made through crb's API, walks as the gallery PR
 * does.
 */

const GIT_WAIT = { timeout: 30_000 };
const KINDS = "src/Kinds.cs";
const boxes = (page: Page) =>
	fileSection(page, KINDS).getByRole("checkbox", {
		name: "Mark cluster reviewed",
	});

test("carried-lines-tick --upto 2: PS1 marked through crb, PS2 opens since PS1 with three pieces and the blank carried (gallery #79, CAR-333)", async ({
	page,
	pr,
	startCrb,
}) => {
	const { s, review, heads } = await buildCase(
		carriedLinesTick,
		{ pr, startCrb },
		2,
	);
	expect(heads).toHaveLength(2);
	// Step 1 made: PS1 is the reviewer's, its cluster reviewed.
	const { patchsets } = await review.session();
	expect(patchsets.map((ps) => ps.head)).toEqual([heads[0]]);
	await openFiles(page, s.url);
	await page
		.getByTestId("head-toast")
		.getByRole("button", { name: "View" })
		.click();
	// Step 2: three pieces to read; the blank, unchanged since PS1, carried.
	await expect(page.getByTestId("to-read")).toHaveText(/3 to read/, GIT_WAIT);
	await expect(progress(page)).toContainText("0 / 3 clusters reviewed");
	await fileSection(page, KINDS)
		.getByRole("button", { name: "Expand file" })
		.click();
	await expect(boxes(page)).toHaveCount(3, GIT_WAIT);
	// The full diff's cluster as the API has it: 1 of 4 lines, by line carry.
	await review.waitCarries(heads[1] as string);
	const view = await review.viewHead(heads[1] as string);
	const cluster = view.files.find((f) => f.path === KINDS)?.clusters[0];
	expect(cluster?.lines).toBe(4);
	expect(cluster?.linesCarried).toEqual({ from: 1, lines: [[1, 2]] });
});
