import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXTENSION_ID } from "../../src/shared/extension";
import {
	checkOutputs,
	extensionId,
	manifestFor,
	manifestProblems,
	PERMISSIONS,
	unzip,
	writeOutputs,
	zip,
	zipName,
} from "./manifest.mjs";

const extDir = new URL("..", import.meta.url);
const read = (file: string) =>
	JSON.parse(readFileSync(new URL(file, extDir), "utf8"));
const base = read("manifest.base.json");
const pkg = read("package.json");

describe("the manifest", () => {
	it("takes its version from package.json", () => {
		expect(manifestFor(base, pkg, { store: false }).version).toBe(pkg.version);
		expect(manifestFor(base, pkg, { store: true }).version).toBe(pkg.version);
	});

	it("asks for exactly the four permissions and no host access", () => {
		expect(PERMISSIONS).toEqual([
			"declarativeContent",
			"activeTab",
			"storage",
			"contextMenus",
		]);
		const m = manifestFor(base, pkg, { store: true });
		expect([...(m.permissions as string[])].sort()).toEqual(
			[...PERMISSIONS].sort(),
		);
		expect(m).not.toHaveProperty("host_permissions");
		expect(m).not.toHaveProperty("content_scripts");
		expect(manifestProblems(m, pkg, { store: true })).toEqual([]);
	});

	it("keeps the key in the unpacked build only", () => {
		expect(manifestFor(base, pkg, { store: false }).key).toBe(base.key);
		expect(manifestFor(base, pkg, { store: true })).not.toHaveProperty("key");
	});

	it("has the key whose ID crb knows (EXTENSION_ID)", () => {
		expect(extensionId(base.key)).toBe(EXTENSION_ID);
	});

	it("flags what the check must refuse", () => {
		const ok = manifestFor(base, pkg, { store: true });
		const problems = (m: Record<string, unknown>, store = true) =>
			manifestProblems(m, pkg, { store, key: base.key });
		expect(problems({ ...ok, permissions: [...PERMISSIONS, "tabs"] })).toEqual([
			expect.stringContaining("permissions"),
		]);
		expect(problems({ ...ok, permissions: PERMISSIONS.slice(1) })).toHaveLength(
			1,
		);
		expect(problems({ ...ok, host_permissions: ["<all_urls>"] })).toEqual([
			"has host_permissions",
		]);
		expect(problems({ ...ok, version: "9.9.9" })).toEqual([
			expect.stringContaining("version 9.9.9"),
		]);
		expect(problems({ ...ok, key: base.key })).toEqual([
			"the store manifest has a key",
		]);
		expect(problems(ok, false)).toEqual([
			"the unpacked manifest's key isn't manifest.base.json's",
		]);
	});
});

it("the extension package declares no dependencies (they live in the root's)", () => {
	// The Dependabot sweep refuses bumps that touch extension/package.json.
	for (const field of [
		"dependencies",
		"devDependencies",
		"peerDependencies",
		"optionalDependencies",
	])
		expect(pkg).not.toHaveProperty(field);
});

it("setup.html links its files relatively (the extension's root isn't /)", () => {
	const html = readFileSync(new URL("src/setup.html", extDir), "utf8");
	const links = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
	expect(links.length).toBeGreaterThan(0);
	for (const link of links) expect(link).toMatch(/^\.\//);
});

describe("zip", () => {
	it("round-trips its entries", () => {
		const entries: [string, Buffer][] = [
			["manifest.json", Buffer.from('{"a":1}')],
			["icons/lit-16.png", Buffer.from([0, 1, 2, 255])],
			["empty.txt", Buffer.alloc(0)],
		];
		expect(unzip(zip(entries))).toEqual(entries);
	});
});

describe("writeOutputs / checkOutputs", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "crb-ext-manifest-"));
		writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
		writeFileSync(join(root, "manifest.base.json"), JSON.stringify(base));
		mkdirSync(join(root, "icons"));
		writeFileSync(join(root, "icons", "lit-16.png"), "png");
		// The icons' SVG sources stay out of the builds.
		mkdirSync(join(root, "icons", "src"));
		writeFileSync(join(root, "icons", "src", "lit.svg"), "<svg/>");
		mkdirSync(join(root, "dist"));
		writeFileSync(join(root, "dist", "worker.js"), "// worker");
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("writes the unpacked build, dist-store and a zip without the key", () => {
		writeOutputs(root);
		const dev = JSON.parse(
			readFileSync(join(root, "dist", "manifest.json"), "utf8"),
		);
		expect(dev.key).toBe(base.key);
		expect(
			readFileSync(join(root, "dist", "icons", "lit-16.png"), "utf8"),
		).toBe("png");
		const entries = unzip(readFileSync(join(root, zipName(pkg.version))));
		expect(entries.map(([n]) => n).sort()).toEqual([
			"icons/lit-16.png",
			"manifest.json",
			"worker.js",
		]);
		const manifest = entries.find(([n]) => n === "manifest.json")?.[1];
		expect(JSON.parse(String(manifest))).not.toHaveProperty("key");
		expect(checkOutputs(root)).toEqual([]);
	});

	it("writes only dist-test in test mode", () => {
		mkdirSync(join(root, "dist-test"));
		writeOutputs(root, { mode: "test" });
		const m = JSON.parse(
			readFileSync(join(root, "dist-test", "manifest.json"), "utf8"),
		);
		expect(m.key).toBe(base.key);
		expect(checkOutputs(root)).toEqual([
			"dist-store is missing",
			`${zipName(pkg.version)} is missing`,
		]);
	});

	it("fails the check when a build asks for more", () => {
		writeFileSync(
			join(root, "manifest.base.json"),
			JSON.stringify({ ...base, host_permissions: ["https://github.com/*"] }),
		);
		writeOutputs(root);
		expect(checkOutputs(root)).toEqual([
			"dist: has host_permissions",
			"dist-store: has host_permissions",
			"zip: has host_permissions",
		]);
	});

	it("fails the check when the zip and dist-store differ", () => {
		writeOutputs(root);
		writeFileSync(join(root, "dist-store", "extra.js"), "");
		expect(checkOutputs(root)).toEqual([
			`${zipName(pkg.version)} doesn't hold dist-store/ exactly`,
		]);
	});
});
