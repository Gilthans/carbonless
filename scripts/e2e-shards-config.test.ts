// playwright.config.ts's shard wiring on the real tree (CAR-524): with
// $CRB_E2E_SHARD each project keeps only its spec files in that shard, and
// a mistake there (a testDir taken from the wrong place, a project left
// out) would silently drop specs from CI. So this loads the config itself,
// as each CI shard does, and checks every (project, spec) of the tree lands
// in exactly one shard.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const root = resolve(import.meta.dirname, "..");
const SHARDS = 6;

interface Project {
	name: string;
	testDir?: string;
	testMatch?: RegExp;
}
interface Config {
	testDir: string;
	projects: Project[];
}

const saved = { ...process.env };
afterEach(() => {
	for (const k of Object.keys(process.env)) {
		if (!(k in saved)) delete process.env[k];
	}
	Object.assign(process.env, saved);
	vi.resetModules();
});

/** The config as Playwright's main process loads it in shard `value`. */
async function load(value: string | undefined): Promise<Config> {
	vi.resetModules();
	// As a worker: no trace run of its own, no worker count written into
	// this run's queue ticket (scripts/queue-guard.mjs).
	process.env.TEST_WORKER_INDEX = "0";
	delete process.env.CRB_NO_PHONE;
	if (value === undefined) delete process.env.CRB_E2E_SHARD;
	else process.env.CRB_E2E_SHARD = value;
	const mod = await import("../playwright.config");
	return mod.default as Config;
}

/** Spec files under `dir`, absolute (Playwright's default testMatch). */
function specs(dir: string): string[] {
	return readdirSync(dir, { recursive: true })
		.map(String)
		.filter((f) => /\.(spec|test)\.[cm]?[jt]sx?$/.test(f))
		.map((f) => join(dir, f));
}

describe("the config's shards", () => {
	it(`put every (project, spec) of the tree in exactly one of ${SHARDS}`, async () => {
		const unsharded = await load(undefined);
		const names = unsharded.projects.map((p) => p.name);
		expect(names).toEqual(["chromium", "phone", "extension"]);
		const files = new Map(
			unsharded.projects.map((p) => [
				p.name,
				specs(resolve(root, p.testDir ?? unsharded.testDir)),
			]),
		);
		// A wrong directory would list nothing and prove nothing.
		for (const [name, list] of files) {
			expect(list.length, name).toBeGreaterThan(name === "extension" ? 0 : 50);
		}
		const hits = new Map<string, number>();
		const perShard: number[] = [];
		for (let i = 1; i <= SHARDS; i++) {
			const config = await load(`${i}/${SHARDS}`);
			expect(config.projects.map((p) => p.name)).toEqual(names);
			let n = 0;
			for (const p of config.projects) {
				expect(p.testMatch, p.name).toBeInstanceOf(RegExp);
				for (const f of files.get(p.name) ?? []) {
					if (!p.testMatch?.test(f)) continue;
					const key = `${p.name} ${f}`;
					hits.set(key, (hits.get(key) ?? 0) + 1);
					n++;
				}
			}
			perShard.push(n);
		}
		const all = [...files].flatMap(([p, list]) => list.map((f) => `${p} ${f}`));
		expect(all.filter((k) => hits.get(k) !== 1)).toEqual([]);
		expect(hits.size).toBe(all.length);
		// Every shard runs something.
		expect(
			perShard.every((n) => n > 0),
			String(perShard),
		).toBe(true);
	});

	it("refuses an unparsable shard", async () => {
		await expect(load("7/6")).rejects.toThrow(/a shard is i\/n/);
	});
});
