import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// The extension's pages and service worker. scripts/build.mjs runs this,
// then writes the manifest and copies the icons (scripts/manifest.mjs).
// `--mode test` builds dist-test/ (the e2e build), with updates.ts swapped
// for updates.test-impl.ts: the tests drive updates and the icon click
// through hooks on the worker's globalThis, which dist/ and dist-store/
// never hold (scripts/manifest.mjs checks both ways).
export default defineConfig(({ mode }) => ({
	root: at("./src"),
	base: "./",
	publicDir: false,
	resolve: {
		alias:
			mode === "test"
				? [
						{
							find: /^\.\/updates$/,
							replacement: at("./src/updates.test-impl.ts"),
						},
					]
				: [],
	},
	build: {
		outDir: at(mode === "test" ? "./dist-test" : "./dist"),
		emptyOutDir: true,
		// The preload polyfill touches `document`, which a service worker lacks.
		modulePreload: false,
		target: "chrome116",
		rollupOptions: {
			input: {
				worker: at("./src/worker.ts"),
				setup: at("./src/setup.html"),
				connect: at("./src/connect.html"),
				bridge: at("./src/bridge.html"),
			},
			output: {
				// The manifest names the worker's file.
				entryFileNames: (chunk) =>
					chunk.name === "worker" ? "worker.js" : "assets/[name]-[hash].js",
			},
		},
	},
}));
