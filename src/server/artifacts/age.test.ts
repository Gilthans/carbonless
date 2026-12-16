import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../../test/git-fixture.js";
import { commitsAgo, patchsetAfter } from "./age.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

let fixture: GitFixture | undefined;
afterEach(() => fixture?.cleanup());

describe("commitsAgo", () => {
	it("counts the commits between an ancestor and the commit shown", async () => {
		fixture = createGitFixture([
			{ message: "a", files: { "a.txt": "1\n" } },
			{ message: "b", files: { "a.txt": "2\n" } },
			{ message: "c", files: { "a.txt": "3\n" } },
			{ message: "d", files: { "a.txt": "4\n" } },
		]);
		const [a, b, , d] = fixture.shas;
		expect(await commitsAgo(fixture.path, b as string, d as string)).toBe(2);
		expect(await commitsAgo(fixture.path, a as string, d as string)).toBe(3);
	});

	it("is unknown for the same commit, a rewritten one, or one the clone lacks", async () => {
		fixture = createGitFixture([
			{ message: "a", files: { "a.txt": "1\n" } },
			{ message: "b", files: { "a.txt": "2\n" } },
		]);
		const [a, b] = fixture.shas as [string, string];
		expect(await commitsAgo(fixture.path, b, b)).toBeNull();
		// Not an ancestor (after a rebase or force-push): nothing to count.
		expect(await commitsAgo(fixture.path, b, a)).toBeNull();
		expect(await commitsAgo(fixture.path, "1".repeat(40), b)).toBeNull();
		// Never an argument to git.
		expect(await commitsAgo(fixture.path, "--output=x", b)).toBeNull();
	});
});

describe("patchsetAfter", () => {
	const sets = [
		{ number: 1, startedAt: Date.parse("2026-12-01T10:00:00Z") },
		{ number: 2, startedAt: Date.parse("2026-12-02T10:00:00Z") },
	];
	it("is the first patch set that started after the attach", () => {
		expect(patchsetAfter("2026-12-01T09:00:00Z", sets)).toBe(1);
		expect(patchsetAfter("2026-12-01T11:00:00Z", sets)).toBe(2);
	});
	it("is the one the next mark starts when none started since", () => {
		expect(patchsetAfter("2026-12-03T00:00:00Z", sets)).toBe(3);
		expect(patchsetAfter("2026-12-03T00:00:00Z", [])).toBe(1);
	});
});
