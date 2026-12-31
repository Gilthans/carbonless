import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homePr } from "../../../test/fake-gh/scenario";
import {
	createHomeFixture,
	type HomeFixture,
} from "../../../test/home-fixture";
import { HomeService } from "../home/homeService.js";
import { saveOverviewSettings } from "../overviewSettings.js";
import { VIEWER_TTL_MS, ViewerCache } from "../viewerCache.js";
import { AutoAnalysis } from "./auto.js";
import { queueKey } from "./queue.js";

// Each fake gh call is a node process: give a loaded machine time.
vi.setConfig({ testTimeout: 60_000 });

/** The setting on the real Home, across a `gh auth switch`. */
describe("automatic analysis and the GitHub login (CAR-604)", () => {
	let fx: HomeFixture;
	let dir: string;
	const saved = {
		config: process.env.XDG_CONFIG_HOME,
		state: process.env.XDG_STATE_HOME,
	};
	beforeEach(() => {
		const pr = (repo: string, number: number, ...requested: string[]) =>
			homePr({ repo, number, author: "alice", requested });
		fx = createHomeFixture({
			repos: {
				"acme/api": {
					prs: [
						pr("acme/api", 1, "Octo"),
						pr("acme/api", 2, "Other"),
						pr("acme/api", 3, "Other"),
					],
				},
				"acme/web": { prs: [pr("acme/web", 9, "Octo", "Other")] },
			},
		});
		dir = mkdtempSync(join(tmpdir(), "crb-auto-login-"));
		process.env.XDG_CONFIG_HOME = join(dir, "config");
		process.env.XDG_STATE_HOME = join(dir, "state");
		mkdirSync(join(dir, "config", "carbonless"), { recursive: true });
		writeFileSync(
			join(dir, "config", "carbonless", "config.json"),
			JSON.stringify({ agent: { command: "x", args: [], env: {} } }),
		);
	});
	afterEach(async () => {
		process.env.XDG_CONFIG_HOME = saved.config;
		process.env.XDG_STATE_HOME = saved.state;
		rmSync(dir, { recursive: true, force: true });
		await fx.cleanup();
	});

	it("after a switch, with only one of two repos due, what waits on the new login is the backlog: nothing is queued", async () => {
		const clock = { now: Date.parse("2026-10-29T12:00:00Z") };
		const gh = { login: "Octo", reads: 0, hold: null as Promise<void> | null };
		const home = new HomeService({
			config: {
				read: async () => ({
					config: {
						views: [{ name: "v", repos: ["acme/api", "acme/web"] }],
						refresh: { minutes: 10 },
					},
					problems: [],
				}),
				update: () => Promise.reject(new Error("not here")),
			},
			started: { list: async () => [] },
			now: () => clock.now,
			viewers: new ViewerCache({
				now: () => clock.now,
				read: async () => {
					gh.reads++;
					const { login } = gh;
					await gh.hold;
					return { login, avatarUrl: "" };
				},
			}),
		});
		const added: string[] = [];
		const auto = new AutoAnalysis({
			home,
			slots: { read: async () => ({}), touched: async () => new Set() },
			queue: { add: (p) => void added.push(queueKey(p)), dropAuto: () => {} },
			self: () => ({ pid: process.pid, port: 1 }),
		});
		await saveOverviewSettings({ auto: true }, auto);
		await auto.settled();

		gh.login = "Other";
		clock.now += VIEWER_TTL_MS + 1_000;
		home.ageForTest("acme/api", -5 * 60_000);
		let release = () => {};
		gh.hold = new Promise((r) => {
			release = r;
		});
		const poll = auto.poll();
		await vi.waitFor(() => expect(gh.reads).toBe(2));
		await home.repo("acme", "api");
		release();
		await poll;
		for (let i = 0; i < 2; i++) {
			clock.now += 5 * 60_000;
			await auto.poll();
		}
		expect(added).toEqual([]);
		const note = JSON.parse(
			readFileSync(
				join(dir, "state", "carbonless", "triage-auto.json"),
				"utf8",
			),
		);
		expect(note.viewer).toBe("other");
		expect(
			note.skipped.map((e: string) => e.slice(0, e.indexOf("@"))).sort(),
		).toEqual(["acme/api#2", "acme/api#3", "acme/web#9"]);
		await auto.stop();
	});
});
