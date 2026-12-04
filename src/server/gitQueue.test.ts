import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { quietFor } from "../../test/sleep";
import { Activity, currentActivity, runIn } from "./activity";
import { catFileCount, closeCatFiles, readObject } from "./catFile";
import {
	gitChildren,
	gitSlotStats,
	inBackground,
	inBackgroundNow,
	runGit,
	runGitFull,
	useGitSlots,
} from "./git";
import { GitSlots } from "./gitSlots";
import { onSpawn } from "./spawnWatch";

/*
 * How many gits run at once, and which first (CAR-368), with real gits,
 * on POSIX and Windows (CI's windows-agent job runs this file). A held git
 * runs a node script, through an alias or as a fetch's ssh, that marks
 * `<name>.started` and waits for `<name>.go` (or its dir going; two
 * minutes at most, should a test die first).
 */
describe("how many gits run at once (CAR-368)", { timeout: 30_000 }, () => {
	const dir = mkdtempSync(join(tmpdir(), "crb-git-queue-"));
	const script = join(dir, "hold.cjs");
	writeFileSync(
		script,
		`const { existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = ${JSON.stringify(dir)};
const name = process.argv[2];
writeFileSync(join(dir, name + ".started"), "");
const until = Date.now() + 120000;
const t = setInterval(() => {
	if (!existsSync(dir) || existsSync(join(dir, name + ".go")) || Date.now() > until) {
		clearInterval(t);
		process.exit(0);
	}
}, 20);
`,
	);
	// Forward slashes: git runs both through its sh, Windows' too.
	const node = `"${process.execPath.replaceAll("\\", "/")}" "${script.replaceAll("\\", "/")}"`;
	/** A local git held until `go(name)`. */
	const hold = (name: string) => ["-c", `alias.hold=!${node}`, "hold", name];
	/** A fetch held on its ssh until `go(name)`: a network git. */
	const fetchHeld = (name: string) => [
		"-c",
		`core.sshCommand=${node} ${name}`,
		"-c",
		"ssh.variant=simple",
		"fetch",
		"ssh://example.invalid/x",
	];
	const started = (name: string) => existsSync(join(dir, `${name}.started`));
	const go = (name: string) => writeFileSync(join(dir, `${name}.go`), "");
	const waitStarted = (name: string) =>
		expect.poll(() => started(name), { timeout: 20_000 }).toBe(true);
	let restore: () => void = () => {};
	afterEach(async () => {
		restore();
		await closeCatFiles();
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("never runs more than the slots; each exit starts the next", async () => {
		restore = useGitSlots(new GitSlots(2));
		const names = ["a0", "a1", "a2", "a3", "a4"];
		const runs = names.map((n) => runGit(".", hold(n)));
		await waitStarted("a0");
		await waitStarted("a1");
		await quietFor(200, "a third git starting while two hold the slots");
		expect(names.filter(started)).toEqual(["a0", "a1"]);
		expect(gitSlotStats()).toMatchObject({ running: 2, queuedForeground: 3 });
		// The leak check sees the queued ones too.
		expect(gitChildren().filter((c) => c.startsWith("(queued) "))).toHaveLength(
			3,
		);
		for (const [i, n] of names.entries()) {
			go(n);
			await runs[i];
			const next = names[i + 2];
			if (next) await waitStarted(next);
			expect(gitSlotStats().running).toBeLessThanOrEqual(2);
		}
		expect(gitSlotStats()).toMatchObject({ running: 0, peak: 2 });
	});

	it("a request's git queued behind background ones starts first", async () => {
		restore = useGitSlots(new GitSlots(2, 2));
		const f0 = runGit(".", hold("b-f0"));
		const f1 = runGit(".", hold("b-f1"));
		await waitStarted("b-f0");
		await waitStarted("b-f1");
		// Compaction's way in (inBackground), and maintenance's (lowPriority).
		const bg = inBackground(() => runGit(".", hold("b-bg")));
		const low = runGit(".", hold("b-low"), { lowPriority: true });
		const fg = runGit(".", hold("b-fg"));
		expect(gitSlotStats()).toMatchObject({
			queuedForeground: 1,
			queuedBackground: 2,
		});
		go("b-f0");
		await f0;
		await waitStarted("b-fg");
		expect(started("b-bg")).toBe(false);
		go("b-f1");
		await f1;
		await waitStarted("b-bg");
		for (const n of ["b-fg", "b-bg", "b-low"]) go(n);
		await Promise.all([fg, bg, low]);
	});

	it("a git started by another's exit runs in its own request's context, not that git's", async () => {
		restore = useGitSlots(new GitSlots(1));
		const seen: { activity: Activity | undefined; background: boolean }[] = [];
		const off = onSpawn((note) => {
			if (note.args.includes("ctx-b"))
				seen.push({
					activity: currentActivity(),
					background: inBackgroundNow(),
				});
		});
		try {
			const a = inBackground(() => runGit(".", hold("ctx-a")));
			await waitStarted("ctx-a");
			const request = new Activity();
			const b = runIn(request, () => runGit(".", hold("ctx-b")));
			// Queued: its request says so.
			expect(request.current()?.name).toBe("git hold (queued)");
			go("ctx-a");
			await a;
			await waitStarted("ctx-b");
			expect(seen).toEqual([{ activity: request, background: false }]);
			expect(request.current()?.name).toBe("git hold");
			go("ctx-b");
			await b;
		} finally {
			off();
		}
	});

	it("a throw before the spawn fails that git alone and frees its slot, even in another git's exit", async () => {
		restore = useGitSlots(new GitSlots(1));
		const off = onSpawn((note) => {
			if (note.args.includes("throw-b")) throw new Error("listener broke");
		});
		try {
			const a = runGit(".", hold("throw-a"));
			await waitStarted("throw-a");
			const b = runGit(".", hold("throw-b"));
			const failed = expect(b).rejects.toThrow(/listener broke/);
			go("throw-a");
			await a;
			await failed;
			expect(started("throw-b")).toBe(false);
			expect(gitSlotStats().running).toBe(0);
			expect((await runGit(".", ["rev-parse", "HEAD"])).trim()).toMatch(
				/^[0-9a-f]{40}$/,
			);
		} finally {
			off();
		}
	});

	it("network gits take no slot: a stalled fetch never holds up a local git", async () => {
		restore = useGitSlots(new GitSlots(1));
		const repo = join(dir, "bare.git");
		await runGit(".", ["init", "--quiet", "--bare", repo]);
		const fetch = runGitFull(repo, fetchHeld("net-a"), { allowFailure: true });
		await waitStarted("net-a");
		expect(gitSlotStats().running).toBe(0);
		await runGit(repo, ["rev-parse", "--git-dir"]);
		// The one slot held by a local git: a fetch still starts.
		const local = runGit(".", hold("net-local"));
		await waitStarted("net-local");
		const second = runGitFull(repo, fetchHeld("net-b"), {
			allowFailure: true,
		});
		await waitStarted("net-b");
		for (const n of ["net-a", "net-b", "net-local"]) go(n);
		await Promise.all([fetch, second, local]);
	});

	it("cat-file --batch processes and attached gits take no slot: no deadlock with them open", async () => {
		restore = useGitSlots(new GitSlots(1));
		const head = (await runGit(".", ["rev-parse", "HEAD"])).trim();
		// A long-running reader stays open after the read.
		expect(await readObject(".", head)).not.toBeNull();
		expect(catFileCount()).toBe(1);
		expect(gitSlotStats().running).toBe(0);
		expect((await runGit(".", ["rev-parse", "HEAD"])).trim()).toBe(head);
		// The one slot held: an attached git (it may wait on the terminal)
		// still runs, and the reader still reads.
		const held = runGit(".", hold("c-held"));
		await waitStarted("c-held");
		expect(
			(
				await runGit(".", ["rev-parse", "HEAD"], {
					attached: true,
					timeoutMs: 30_000,
				})
			).trim(),
		).toBe(head);
		expect(await readObject(".", head)).not.toBeNull();
		go("c-held");
		await held;
	});

	it("a queued git's timeout counts from its start; an abort drops it from the queue", async () => {
		restore = useGitSlots(new GitSlots(1));
		const held = runGit(".", hold("t-held"));
		await waitStarted("t-held");
		let settled = false;
		// allowFailure: once started, a loaded machine may take its 200 ms.
		const timed = runGitFull(".", ["rev-parse", "HEAD"], {
			timeoutMs: 200,
			allowFailure: true,
		}).finally(() => {
			settled = true;
		});
		const stop = new AbortController();
		const aborted = runGit(".", hold("t-aborted"), { signal: stop.signal });
		expect(gitSlotStats().queuedForeground).toBe(2);
		stop.abort();
		await expect(aborted).rejects.toThrow(/stopped/);
		expect(gitSlotStats().queuedForeground).toBe(1);
		await quietFor(400, "the queued git timing out before it started");
		expect(settled).toBe(false);
		go("t-held");
		await held;
		await timed;
		expect(started("t-aborted")).toBe(false);
	});
});
