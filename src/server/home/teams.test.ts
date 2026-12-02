import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ViewerOrgs } from "./prFacts.js";
import { TEAMS_MAX_AGE_MS, TEAMS_RETRY_MS, ViewerTeams } from "./teams.js";

const T0 = Date.parse("2026-12-02T12:00:00Z");

let dir: string | undefined;
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});
const file = () => {
	dir ??= mkdtempSync(join(tmpdir(), "crb-teams-"));
	return join(dir, "home", "teams.json");
};

/** A read the test answers by hand, one at a time. */
function gate() {
	const calls: string[] = [];
	let answer: ((v: ViewerOrgs) => void) | undefined;
	let fail: ((e: unknown) => void) | undefined;
	const read = (login: string) => {
		calls.push(login);
		return new Promise<ViewerOrgs>((resolve, reject) => {
			answer = resolve;
			fail = reject;
		});
	};
	return {
		calls,
		read,
		answer: (v: ViewerOrgs) => answer?.(v),
		fail: (e: unknown) => fail?.(e),
	};
}

const BACKEND: ViewerOrgs = { orgs: ["acme"], teams: ["acme/backend"] };

describe("ViewerTeams", () => {
	it("waits for the first read only; a kept list answers at once and is read again in the background once old", async () => {
		const clock = { now: T0 };
		const g = gate();
		const teams = new ViewerTeams({ now: () => clock.now, read: g.read });
		const first = teams.get("Octo");
		await expect.poll(() => g.calls.length).toBe(1);
		g.answer(BACKEND);
		expect(await first).toMatchObject(BACKEND);
		expect(teams.teams("octo")).toEqual(["acme/backend"]);

		clock.now = T0 + TEAMS_MAX_AGE_MS - 1;
		expect(await teams.get("Octo")).toMatchObject(BACKEND);
		expect(g.calls).toHaveLength(1);

		clock.now = T0 + TEAMS_MAX_AGE_MS;
		// Answered from the kept list while the read is out (held here).
		expect(await teams.get("Octo")).toMatchObject(BACKEND);
		expect(await teams.get("Octo")).toMatchObject(BACKEND);
		expect(g.calls).toHaveLength(2);
		g.answer({ orgs: ["acme"], teams: ["acme/infra"] });
		await teams.flushed();
		expect(teams.teams("Octo")).toEqual(["acme/infra"]);
	});

	it("counts a changed list, never an unchanged one (order and case aside)", async () => {
		const clock = { now: T0 };
		const answers: ViewerOrgs[] = [
			{ orgs: ["acme"], teams: ["acme/a", "acme/b"] },
			{ orgs: ["ACME"], teams: ["acme/B", "acme/a"] },
			{ orgs: ["acme"], teams: ["acme/a"] },
			{ orgs: [], teams: null },
		];
		const teams = new ViewerTeams({
			now: () => clock.now,
			read: async () => answers.shift() ?? { orgs: [], teams: null },
		});
		await teams.get("octo");
		expect(teams.changes).toBe(1);
		for (const expected of [1, 2, 3]) {
			clock.now += TEAMS_MAX_AGE_MS;
			await teams.get("octo");
			await teams.flushed();
			expect(teams.changes).toBe(expected);
		}
	});

	it("a failed first read throws, and the next ask reads again", async () => {
		let n = 0;
		const teams = new ViewerTeams({
			now: () => T0,
			read: async () => {
				n++;
				if (n === 1) throw new Error("offline");
				return BACKEND;
			},
		});
		await expect(teams.get("octo")).rejects.toThrow(/offline/);
		expect(await teams.get("octo")).toMatchObject(BACKEND);
	});

	it("a failed background read keeps the old list and is tried again after TEAMS_RETRY_MS", async () => {
		const clock = { now: T0 };
		let n = 0;
		const teams = new ViewerTeams({
			now: () => clock.now,
			read: async () => {
				n++;
				if (n === 2) throw new Error("offline");
				return BACKEND;
			},
		});
		await teams.get("octo");
		clock.now = T0 + TEAMS_MAX_AGE_MS;
		expect(await teams.get("octo")).toMatchObject(BACKEND);
		await teams.flushed();
		expect(n).toBe(2);
		clock.now += TEAMS_RETRY_MS - 1;
		await teams.get("octo");
		await teams.flushed();
		expect(n).toBe(2);
		clock.now += 1;
		await teams.get("octo");
		await teams.flushed();
		expect(n).toBe(3);
	});

	it("another login's list is never used", async () => {
		const g = gate();
		const teams = new ViewerTeams({ now: () => T0, read: g.read });
		const first = teams.get("octo");
		await expect.poll(() => g.calls.length).toBe(1);
		g.answer(BACKEND);
		await first;
		expect(teams.teams("someone")).toBe(null);
		const other = teams.get("someone");
		await expect.poll(() => g.calls).toEqual(["octo", "someone"]);
		g.answer({ orgs: [], teams: [] });
		expect(await other).toMatchObject({ teams: [] });
	});

	describe("kept on disk", () => {
		it("a restart answers from the file at once, and reads again only once it's old", async () => {
			const clock = { now: T0 };
			const path = file();
			const before = new ViewerTeams({
				file: path,
				now: () => clock.now,
				read: async () => BACKEND,
			});
			await before.get("Octo");
			await before.flushed();
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
				login: "Octo",
				at: T0,
				...BACKEND,
			});

			const g = gate();
			clock.now = T0 + TEAMS_MAX_AGE_MS - 1;
			const after = new ViewerTeams({
				file: path,
				now: () => clock.now,
				read: g.read,
			});
			expect(await after.get("octo")).toMatchObject(BACKEND);
			expect(g.calls).toEqual([]);
			clock.now = T0 + TEAMS_MAX_AGE_MS;
			expect(await after.get("octo")).toMatchObject(BACKEND);
			expect(g.calls).toEqual(["octo"]);
			g.answer(BACKEND);
			await after.flushed();
			expect(JSON.parse(readFileSync(path, "utf8")).at).toBe(clock.now);
		});

		it.each([
			["not JSON", "{"],
			["not an entry", "[]"],
			["no login", JSON.stringify({ at: T0, ...BACKEND })],
			["a bad date", JSON.stringify({ login: "octo", at: "x", ...BACKEND })],
			[
				"teams that aren't names",
				JSON.stringify({ login: "octo", at: T0, orgs: [], teams: [1] }),
			],
			[
				"another login's",
				JSON.stringify({ login: "someone", at: T0, ...BACKEND }),
			],
		])("%s: no list, so the first ask reads", async (_, text) => {
			const path = file();
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, text);
			const g = gate();
			const teams = new ViewerTeams({
				file: path,
				now: () => T0,
				read: g.read,
			});
			const got = teams.get("octo");
			await expect.poll(() => g.calls).toEqual(["octo"]);
			g.answer(BACKEND);
			expect(await got).toMatchObject(BACKEND);
		});

		it("a date in the future reads as old", async () => {
			const path = file();
			const kept = new ViewerTeams({
				file: path,
				now: () => T0 + 60 * 60_000,
				read: async () => BACKEND,
			});
			await kept.get("octo");
			await kept.flushed();
			const g = gate();
			const teams = new ViewerTeams({
				file: path,
				now: () => T0,
				read: g.read,
			});
			expect(await teams.get("octo")).toMatchObject(BACKEND);
			expect(g.calls).toEqual(["octo"]);
			g.answer(BACKEND);
			await teams.flushed();
		});

		it("reset() forgets it, on disk too, and a read begun before keeps nothing", async () => {
			const path = file();
			const g = gate();
			const teams = new ViewerTeams({
				file: path,
				now: () => T0,
				read: g.read,
			});
			const first = teams.get("octo");
			await expect.poll(() => g.calls.length).toBe(1);
			g.answer(BACKEND);
			await first;
			await teams.flushed();
			expect(existsSync(path)).toBe(true);

			const stale = new ViewerTeams({
				file: path,
				now: () => T0 + TEAMS_MAX_AGE_MS,
				read: g.read,
			});
			await stale.get("octo");
			expect(g.calls).toHaveLength(2);
			stale.reset();
			g.answer({ orgs: [], teams: [] });
			await stale.flushed();
			expect(existsSync(path)).toBe(false);
			expect(stale.teams("octo")).toBe(null);
		});
	});
});
