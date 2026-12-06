import { randomBytes } from "node:crypto";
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
	FONT_LICENCES,
	manifestFor,
	manifestProblems,
	PERMISSIONS,
	testBuildProblems,
	unzip,
	writeOutputs,
	ZIP_MAX_BYTES,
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

	it("asks for exactly the five permissions and no host access", () => {
		expect(PERMISSIONS).toEqual([
			"declarativeContent",
			"activeTab",
			"storage",
			"contextMenus",
			"alarms",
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

	it("lets any page open connect.html and frame bridge.html, in every build", () => {
		for (const store of [false, true])
			expect(
				manifestFor(base, pkg, { store }).web_accessible_resources,
			).toEqual([
				{ resources: ["connect.html", "bridge.html"], matches: ["<all_urls>"] },
			]);
	});

	it("flags web-accessible resources other than connect.html and bridge.html for all URLs", () => {
		const ok = manifestFor(base, pkg, { store: true });
		const problems = (war: unknown) =>
			manifestProblems({ ...ok, web_accessible_resources: war }, pkg, {
				store: true,
			});
		const want = expect.stringContaining("web_accessible_resources");
		expect(problems(undefined)).toEqual([want]);
		expect(
			problems([{ resources: ["connect.html"], matches: ["<all_urls>"] }]),
		).toEqual([want]);
		expect(
			problems([
				{
					resources: ["connect.html", "bridge.html", "setup.html"],
					matches: ["<all_urls>"],
				},
			]),
		).toEqual([want]);
		expect(
			problems([
				{
					resources: ["connect.html", "bridge.html"],
					matches: ["https://*/*"],
				},
			]),
		).toEqual([want]);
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

it.each([
	["BADGE_COLOR", "warn"],
	["OK_COLOR", "ok"],
	["BAD_COLOR", "bad"],
])("the badge's %s is crb's --color-%s", (name, token) => {
	const badge = readFileSync(new URL("src/badge.ts", extDir), "utf8");
	const css = readFileSync(new URL("../src/web/index.css", extDir), "utf8");
	const color = badge.match(new RegExp(`${name} = "(#[0-9a-f]{6})"`, "i"))?.[1];
	const want = css.match(
		new RegExp(`--color-${token}:\\s*(#[0-9a-f]{6})`, "i"),
	)?.[1];
	expect(color).toBeDefined();
	expect(color?.toLowerCase()).toBe(want?.toLowerCase());
});

it("the badge's default title is the manifest's", () => {
	const badge = readFileSync(new URL("src/badge.ts", extDir), "utf8");
	const title = badge.match(/DEFAULT_TITLE = "([^"]+)"/)?.[1];
	expect(title).toBe(base.action.default_title);
});

it.each(["setup.html", "connect.html", "bridge.html"])(
	"%s links its files relatively (the extension's root isn't /)",
	(page) => {
		const html = readFileSync(new URL(`src/${page}`, extDir), "utf8");
		const links = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(
			(m) => m[1],
		);
		expect(links.length).toBeGreaterThan(0);
		// ./ (the page's own files) or ../ (crb's brand files, bundled by Vite).
		for (const link of links) expect(link).toMatch(/^\.\.?\//);
	},
);

describe("the connect pages wear crb's Mark + Wordmark", () => {
	// Brand.tsx's StarO, from its own formula: a disc with a four-point star.
	const r = 190;
	const k = 0.29 * r;
	const n = (v: number) => Number(v.toFixed(4));
	const star = `M297 ${266 - r}Q${n(297 + k)} ${n(266 - k)} ${297 + r} 266Q${n(297 + k)} ${n(266 + k)} 297 ${266 + r}Q${n(297 - k)} ${n(266 + k)} ${297 - r} 266Q${n(297 - k)} ${n(266 - k)} 297 ${266 - r}Z`;
	const starO = `M15 266A282 266 0 1 0 579 266A282 266 0 1 0 15 266Z${star}`;

	it("keeps Brand.tsx's StarO formula (the test's copy is current)", () => {
		const brand = readFileSync(
			new URL("../src/web/brand/Brand.tsx", extDir),
			"utf8",
		);
		expect(brand).toContain("const r = 190;");
		expect(brand).toContain("const k = 0.29 * r;");
		expect(brand).toContain(
			"M15 266A282 266 0 1 0 579 266A282 266 0 1 0 15 266Z$" + "{star}",
		);
	});

	it.each(["connect.html", "setup.html"])("%s", (page) => {
		const html = readFileSync(new URL(`src/${page}`, extDir), "utf8");
		expect(html).toContain('src="../../src/web/brand/mark.svg"');
		expect(html).toContain('<span class="sr-only">carbonless</span>');
		expect(html).toContain(`d="${starO}"`);
		expect(html).toMatch(
			/<span aria-hidden="true">carb<\/span><svg class="star-o"[^>]*viewBox="0 0 582 532">/,
		);
	});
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

	it("fails the check when a bundled font ships without its licence, or is unknown", () => {
		mkdirSync(join(root, "dist", "assets"));
		writeFileSync(join(root, "dist", "assets", "outfit-latin-x1.woff2"), "f");
		writeFileSync(join(root, "dist", "assets", "comic-sans-x2.woff2"), "f");
		writeOutputs(root);
		expect(checkOutputs(root)).toEqual([
			"dist-store: assets/comic-sans-x2.woff2 is a font with no known licence",
			`dist-store: assets/outfit-latin-x1.woff2 ships without ${FONT_LICENCES.outfit?.to}`,
		]);
	});

	it("passes a bundled font with its licence", () => {
		mkdirSync(join(root, "dist", "assets"));
		mkdirSync(join(root, "dist", "licenses"));
		writeFileSync(join(root, "dist", "assets", "outfit-latin-x1.woff2"), "f");
		writeFileSync(join(root, "dist", "licenses", "outfit-OFL.txt"), "OFL");
		writeOutputs(root);
		expect(checkOutputs(root)).toEqual([]);
	});

	it("fails the check when the zip outgrows its ceiling", () => {
		writeFileSync(
			join(root, "dist", "big.bin"),
			randomBytes(ZIP_MAX_BYTES + 1000),
		);
		writeOutputs(root);
		expect(checkOutputs(root)).toEqual([
			expect.stringMatching(/is \d+ bytes, over 200000$/),
		]);
	});

	it("fails the check when the e2e build's test hooks reach dist or the store", () => {
		mkdirSync(join(root, "dist", "assets"));
		writeFileSync(
			join(root, "dist", "assets", "x.js"),
			"globalThis.__crbTestClick=c",
		);
		writeOutputs(root);
		expect(checkOutputs(root)).toEqual([
			"dist: assets/x.js holds a test hook (__crbTest…)",
			"dist-store: assets/x.js holds a test hook (__crbTest…)",
		]);
	});

	it("checks the e2e build has its test hooks on its worker", () => {
		mkdirSync(join(root, "dist-test"));
		writeFileSync(join(root, "dist-test", "worker.js"), "// worker");
		expect(testBuildProblems(root)).toEqual([
			"dist-test/worker.js lacks __crbTestClick",
			"dist-test/worker.js lacks __crbTestUpdates",
			"dist-test/worker.js lacks __crbTestTurnTick",
		]);
		writeFileSync(
			join(root, "dist-test", "worker.js"),
			"g.__crbTestUpdates=h;g.__crbTestClick=c;g.__crbTestTurnTick=t",
		);
		expect(testBuildProblems(root)).toEqual([]);
	});
});
