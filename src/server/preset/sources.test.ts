import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type FakeArtifacts,
	prView,
	reviewThread,
	threadComment,
} from "../../../test/fake-gh/scenario.js";
import { GIT_TEST_TIMEOUTS } from "../../../test/git-fixture.js";
import { createPrFixture, type PrFixture } from "../../../test/pr-fixture.js";
import { assetUrl } from "../../shared/githubAssets.js";
import { ArtifactStore } from "../artifacts/store.js";
import { closeCatFiles } from "../catFile.js";
import { RefStore } from "../review/refStore.js";
import { type PresetSources, presetSources } from "./sources.js";

/** What a preset's triage reads of GitHub before its review is open (CAR-604). */

vi.setConfig(GIT_TEST_TIMEOUTS);

const REVIEW = "01k9e6m2q8x4v7c3n5b0h1j2t6";
let pr: PrFixture;
let sources: PresetSources;

const made = () =>
	presetSources({
		repo: pr.repo.path,
		ref: { owner: "acme", repo: "widget", number: 12 },
		url: "https://github.com/acme/widget/pull/12",
		head: pr.head(),
		reviewId: REVIEW,
		viewer: "octo-cat",
	});
beforeEach(() => {
	pr = createPrFixture();
	sources = made();
});
afterEach(async () => {
	await sources.close();
	await closeCatFiles();
	await pr.cleanup();
});

const scenario = (artifacts?: FakeArtifacts, assets?: Record<string, string>) =>
	pr.scenario({
		...(assets ? { assets } : {}),
		prs: {
			12: {
				view: prView({
					headRefOid: pr.head(),
					baseRefName: "main",
					body: "It keeps the old behaviour.",
				}),
				graphql: {
					reviewThreads: [
						reviewThread({ path: "a.txt", line: 2 }, [
							threadComment({
								login: "bob",
								text: "On the code",
								commit: pr.head(),
							}),
						]),
					],
				},
				...(artifacts ? { artifacts } : {}),
			},
		},
	});
const at = () => sources.at({ head: pr.head(), base: pr.mergeBase, files: [] });
/** gh's calls: each starts a line of the log, a query's own lines follow it. */
const calls = () =>
	pr
		.ghLog()
		.split("\n")
		.filter((l) => l.startsWith("api "));

describe("presetSources", () => {
	it("the description is one read of GitHub, for every patch set: no thread, no timeline", async () => {
		scenario();
		const read = await Promise.all([at().description(), at().description()]);
		expect(read).toEqual([
			"It keeps the old behaviour.",
			"It keeps the old behaviour.",
		]);
		await sources.close();
		expect(calls()).toHaveLength(1);
		expect(pr.ghLog()).not.toContain("reviewThreads");
	});

	it("the comments are read when a source needs them", async () => {
		scenario();
		expect((await at().comments()).map((c) => c.body)).toEqual(["On the code"]);
	});

	it("what the reviewer's synced artifact pushed is never stored as one of GitHub's (CAR-613)", async () => {
		const version = (body: string, actor: string) => ({
			commit_oid: pr.head(),
			body,
			actor,
			created_at: "2026-01-01T00:00:00Z",
		});
		scenario({
			items: [
				{
					number: 4,
					creator: "Octo_Cat",
					name: "notes.md",
					type: "generic",
					versions: [version("mine\n", "Octo_Cat")],
				},
				{
					number: 5,
					creator: "bob",
					name: "Report",
					type: "generic",
					versions: [version("theirs\n", "bob")],
				},
			],
		});
		const store = new ArtifactStore(
			new RefStore(pr.repo.path),
			REVIEW,
			"octo-cat",
		);
		await store.attach({
			commit: pr.head(),
			side: "head",
			path: "notes.md",
			content: Buffer.from("mine\n"),
			mediaType: "text/markdown",
		});
		await store.setSync("notes.md", true, "notes.md");
		await store.link("notes.md", 4);
		const paths = (await at().artifacts()).map((a) => a.path).sort();
		expect(paths).toEqual(["github/bob/Report.md", "notes.md"]);
	});

	it("an image it couldn't take isn't transferred again by the review's next pull (CAR-623)", async () => {
		const asset = "aaaaaaaa-0000-4000-8000-000000000001";
		scenario(
			{
				items: [
					{
						number: 6,
						creator: "bob",
						name: "shot.png",
						type: "generic",
						versions: [
							{
								commit_oid: pr.head(),
								body: `![shot](${assetUrl(asset)})`,
								actor: "bob",
								created_at: "2026-01-01T00:00:00Z",
							},
						],
					},
				],
			},
			{ [asset]: Buffer.from("no image").toString("base64") },
		);
		const transfers = () =>
			calls().filter((l) => l.includes("user-attachments")).length;
		expect(await at().artifacts()).toEqual([]);
		expect(transfers()).toBe(1);
		await sources.close();
		sources = made();
		expect(await at().artifacts()).toEqual([]);
		expect(transfers()).toBe(1);
	});
});
