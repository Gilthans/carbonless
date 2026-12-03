#!/usr/bin/env node
// The extension's manifest and store zip (CAR-370). After `vite build`:
//
//   node scripts/manifest.mjs [--mode test]
//     writes dist/manifest.json (manifest.base.json + package.json's
//     version, with the public `key`, so an unpacked build has the store's
//     ID) and copies icons/ in; then dist-store/ (the same, its manifest
//     without `key`: the store refuses one) and
//     carbonless-extension-<version>.zip of dist-store/. `--mode test`
//     does dist-test/ only (the e2e build).
//   node scripts/manifest.mjs --check
//     checks those outputs (CI's lint job): the version is package.json's,
//     the permissions are exactly PERMISSIONS, no host permissions, the
//     web-accessible resources are exactly WEB_ACCESSIBLE, `key` only in
//     the unpacked build, no e2e test hook (`__crbTest…`) in either build,
//     every bundled font ships with its licence, the zip stays under
//     ZIP_MAX_BYTES, and the zip holds dist-store/ exactly.
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const here = fileURLToPath(new URL("..", import.meta.url));

/** The only permissions the extension may ask for (none warns on install). */
export const PERMISSIONS = [
	"declarativeContent",
	"activeTab",
	"storage",
	"contextMenus",
	"alarms",
];

/**
 * The pages any site may reach: crb's settings opens connect.html and
 * frames bridge.html, from whatever origin crb is browsed at.
 */
export const WEB_ACCESSIBLE = [
	{ resources: ["connect.html", "bridge.html"], matches: ["<all_urls>"] },
];

/** The e2e build's hooks on the worker (src/updates.test-impl.ts). */
export const TEST_HOOKS = [
	"__crbTestClick",
	"__crbTestUpdates",
	"__crbTestTurnTick",
];

/** The ID Chrome derives from a manifest `key` (base64 DER public key). */
export function extensionId(key) {
	const hex = createHash("sha256")
		.update(Buffer.from(key, "base64"))
		.digest("hex")
		.slice(0, 32);
	return [...hex]
		.map((c) => String.fromCharCode(97 + Number.parseInt(c, 16)))
		.join("");
}

/** The built manifest: the base plus the version; no `key` for the store. */
export function manifestFor(base, pkg, { store }) {
	const { key, ...rest } = base;
	const manifest = { ...rest, version: pkg.version };
	return store ? manifest : { ...manifest, key };
}

/** What's wrong with a built manifest; empty when nothing is. */
export function manifestProblems(manifest, pkg, { store, key }) {
	const problems = [];
	if (manifest.manifest_version !== 3) problems.push("not Manifest V3");
	if (manifest.version !== pkg.version)
		problems.push(
			`version ${manifest.version} isn't package.json's ${pkg.version}`,
		);
	const perms = manifest.permissions ?? [];
	if (
		perms.length !== PERMISSIONS.length ||
		!PERMISSIONS.every((p) => perms.includes(p))
	)
		problems.push(
			`permissions ${JSON.stringify(perms)}, want exactly ${JSON.stringify(PERMISSIONS)}`,
		);
	for (const field of [
		"host_permissions",
		"optional_permissions",
		"optional_host_permissions",
	])
		if (field in manifest) problems.push(`has ${field}`);
	const scripts = manifest.content_scripts ?? [];
	if (scripts.length) problems.push("has content_scripts");
	if (
		JSON.stringify(manifest.web_accessible_resources) !==
		JSON.stringify(WEB_ACCESSIBLE)
	)
		problems.push(
			`web_accessible_resources ${JSON.stringify(manifest.web_accessible_resources)}, want exactly ${JSON.stringify(WEB_ACCESSIBLE)}`,
		);
	if (store && "key" in manifest) problems.push("the store manifest has a key");
	if (!store && manifest.key !== key)
		problems.push("the unpacked manifest's key isn't manifest.base.json's");
	return problems;
}

/** A zip (deflated, fixed timestamps) of `[name, data]` entries. */
export function zip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const [name, data] of entries) {
		const nameBuf = Buffer.from(name, "utf8");
		const packed = deflateRawSync(data);
		const crc = crc32(data);
		const head = Buffer.alloc(30);
		head.writeUInt32LE(0x04034b50, 0);
		head.writeUInt16LE(20, 4);
		head.writeUInt16LE(0x0800, 6); // UTF-8 names
		head.writeUInt16LE(8, 8); // deflate
		head.writeUInt16LE(0, 10); // 00:00
		head.writeUInt16LE(0x21, 12); // 1980-01-01
		head.writeUInt32LE(crc, 14);
		head.writeUInt32LE(packed.length, 18);
		head.writeUInt32LE(data.length, 22);
		head.writeUInt16LE(nameBuf.length, 26);
		head.writeUInt16LE(0, 28);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		head.copy(central, 8, 6, 30); // flags … name length, extra length
		central.writeUInt16LE(0, 32); // comment
		central.writeUInt16LE(0, 34); // disk
		central.writeUInt16LE(0, 36); // internal attributes
		central.writeUInt32LE(0, 38); // external attributes
		central.writeUInt32LE(offset, 42);
		locals.push(head, nameBuf, packed);
		centrals.push(central, nameBuf);
		offset += head.length + nameBuf.length + packed.length;
	}
	const dir = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(dir.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, dir, end]);
}

/** The entries of a zip `zip()` wrote: `[name, data][]`. */
export function unzip(buf) {
	const end = buf.length - 22;
	if (buf.readUInt32LE(end) !== 0x06054b50) throw new Error("not a zip");
	const count = buf.readUInt16LE(end + 10);
	let at = buf.readUInt32LE(end + 16);
	const entries = [];
	for (let i = 0; i < count; i++) {
		if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("bad zip");
		const size = buf.readUInt32LE(at + 20);
		const nameLen = buf.readUInt16LE(at + 28);
		const extraLen = buf.readUInt16LE(at + 30);
		const commentLen = buf.readUInt16LE(at + 32);
		const local = buf.readUInt32LE(at + 42);
		const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
		const dataAt =
			local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
		entries.push([name, inflateRawSync(buf.subarray(dataAt, dataAt + size))]);
		at += 46 + nameLen + extraLen + commentLen;
	}
	return entries;
}

/** Every file under `dir`, as forward-slash paths relative to it, sorted. */
function filesUnder(dir) {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((d) => d.isFile())
		.map((d) => relative(dir, join(d.parentPath, d.name)).replaceAll("\\", "/"))
		.sort();
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) =>
	writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);

export const zipName = (version) => `carbonless-extension-${version}.zip`;

function inputs(root) {
	return {
		pkg: readJson(join(root, "package.json")),
		base: readJson(join(root, "manifest.base.json")),
	};
}

/** Writes the manifests, icons, dist-store/ and the zip (see the header). */
export function writeOutputs(root = here, { mode = "production" } = {}) {
	const { pkg, base } = inputs(root);
	const dist = join(root, mode === "test" ? "dist-test" : "dist");
	if (!existsSync(dist)) throw new Error(`${dist} is missing: run vite build`);
	// The PNGs only: icons/src/ holds the SVGs `pnpm icons` renders them from.
	cpSync(join(root, "icons"), join(dist, "icons"), {
		recursive: true,
		filter: (src) => !src.startsWith(join(root, "icons", "src")),
	});
	writeJson(
		join(dist, "manifest.json"),
		manifestFor(base, pkg, { store: false }),
	);
	if (mode === "test") return;
	const store = join(root, "dist-store");
	rmSync(store, { recursive: true, force: true });
	cpSync(dist, store, { recursive: true });
	writeJson(
		join(store, "manifest.json"),
		manifestFor(base, pkg, { store: true }),
	);
	const entries = filesUnder(store).map((f) => [
		f,
		readFileSync(join(store, f)),
	]);
	writeFileSync(join(root, zipName(pkg.version)), zip(entries));
}

/** The script files under `dir` that hold an e2e test hook. */
function hookProblems(dir) {
	return filesUnder(dir)
		.filter((f) => /\.(m?js|html)$/.test(f))
		.filter((f) => readFileSync(join(dir, f), "utf8").includes("__crbTest"))
		.map((f) => `${f} holds a test hook (__crbTest…)`);
}

/**
 * The fonts the pages bundle (crb's, OFL-1.1) and the licence each must
 * ship with, under licenses/ (scripts/build.mjs copies them).
 */
export const FONT_LICENCES = {
	outfit: {
		from: "@fontsource-variable/outfit/LICENSE",
		to: "licenses/outfit-OFL.txt",
	},
	"atkinson-hyperlegible-next": {
		from: "@fontsource-variable/atkinson-hyperlegible-next/LICENSE",
		to: "licenses/atkinson-hyperlegible-next-OFL.txt",
	},
};

/** The store zip's ceiling: the fonts are most of it. */
export const ZIP_MAX_BYTES = 200_000;

/** A bundled font without its licence, or one we don't know. */
function fontLicenceProblems(dir) {
	const files = filesUnder(dir);
	const problems = [];
	for (const font of files.filter((f) => f.endsWith(".woff2"))) {
		const name = font.split("/").pop() ?? font;
		const family = Object.keys(FONT_LICENCES).find((f) =>
			name.startsWith(`${f}-`),
		);
		if (!family) problems.push(`${font} is a font with no known licence`);
		else if (!files.includes(FONT_LICENCES[family].to))
			problems.push(`${font} ships without ${FONT_LICENCES[family].to}`);
	}
	return problems;
}

/** What's wrong with the e2e build (dist-test/): its worker lacks a hook. */
export function testBuildProblems(root = here) {
	const worker = join(root, "dist-test", "worker.js");
	if (!existsSync(worker)) return ["dist-test/worker.js is missing"];
	const code = readFileSync(worker, "utf8");
	return TEST_HOOKS.filter((h) => !code.includes(h)).map(
		(h) => `dist-test/worker.js lacks ${h}`,
	);
}

/** What's wrong with the built outputs; empty when nothing is. */
export function checkOutputs(root = here) {
	const { pkg, base } = inputs(root);
	const problems = [];
	const dist = join(root, "dist");
	const store = join(root, "dist-store");
	const zipPath = join(root, zipName(pkg.version));
	for (const path of [dist, store, zipPath])
		if (!existsSync(path)) problems.push(`${relative(root, path)} is missing`);
	if (problems.length) return problems;
	const at = (where, list) => list.map((p) => `${where}: ${p}`);
	problems.push(
		...at(
			"dist",
			manifestProblems(readJson(join(dist, "manifest.json")), pkg, {
				store: false,
				key: base.key,
			}),
		),
		...at(
			"dist-store",
			manifestProblems(readJson(join(store, "manifest.json")), pkg, {
				store: true,
			}),
		),
	);
	problems.push(
		...at("dist", hookProblems(dist)),
		...at("dist-store", hookProblems(store)),
		...at("dist-store", fontLicenceProblems(store)),
	);
	// One read: the size checked is the bytes unzipped (no stat-then-read race).
	const zip = readFileSync(zipPath);
	if (zip.length > ZIP_MAX_BYTES)
		problems.push(
			`${zipName(pkg.version)} is ${zip.length} bytes, over ${ZIP_MAX_BYTES}`,
		);
	const entries = unzip(zip);
	const names = entries.map(([n]) => n).sort();
	if (JSON.stringify(names) !== JSON.stringify(filesUnder(store)))
		problems.push(`${zipName(pkg.version)} doesn't hold dist-store/ exactly`);
	for (const name of names)
		if (/\.(pem|map)$/.test(name)) problems.push(`the zip holds ${name}`);
	const inZip = entries.find(([n]) => n === "manifest.json");
	if (!inZip) problems.push("the zip has no manifest.json");
	else
		problems.push(
			...at(
				"zip",
				manifestProblems(JSON.parse(inZip[1].toString("utf8")), pkg, {
					store: true,
				}),
			),
		);
	return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	if (args.includes("--check")) {
		const problems = checkOutputs();
		for (const p of problems) console.error(`✗ ${p}`);
		if (problems.length) process.exit(1);
		console.log("extension manifest: ok");
	} else {
		const i = args.indexOf("--mode");
		writeOutputs(here, { mode: i >= 0 ? args[i + 1] : "production" });
	}
}
