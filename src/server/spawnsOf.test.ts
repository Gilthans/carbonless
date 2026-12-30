import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	createGitFixture,
	GIT_TEST_TIMEOUTS,
	type GitFixture,
} from "../../test/git-fixture.js";
import { countSpawns, spawnsOf } from "../../test/spawn-count.js";
import { runGit } from "./git.js";

// Real git processes: see GIT_TEST_TIMEOUTS.
vi.setConfig(GIT_TEST_TIMEOUTS);

let fixture: GitFixture;
beforeEach(() => {
	fixture = createGitFixture([{ message: "base", files: { "a.txt": "a\n" } }]);
});
afterEach(() => fixture.cleanup());

it("spawnsOf counts what the run starts, not what earlier work starts meanwhile (CAR-618)", async () => {
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const earlier = gate.then(() => runGit(fixture.path, ["rev-parse", "HEAD"]));
	const all = countSpawns();
	try {
		const { answer, calls } = await spawnsOf(async () => {
			release();
			await earlier;
			// More at once than there are slots: some wait in the queue, and
			// start in another git's exit.
			return Promise.all(
				Array.from({ length: 40 }, () =>
					runGit(fixture.path, ["cat-file", "-t", "HEAD"]),
				),
			);
		});
		expect(answer).toHaveLength(40);
		expect(calls).toEqual(Array(40).fill("git cat-file -t HEAD"));
		expect(all.calls).toContain("git rev-parse HEAD");
	} finally {
		all.stop();
	}
});
