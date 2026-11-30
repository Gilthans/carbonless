import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// The extension's pages and service worker. scripts/build.mjs runs this,
// then writes the manifest and copies the icons (scripts/manifest.mjs).
// `--mode test` builds dist-test/ (the e2e build).
export default defineConfig(({ mode }) => ({
	root: at("./src"),
	base: "./",
	publicDir: false,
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
			},
			output: {
				// The manifest names the worker's file.
				entryFileNames: (chunk) =>
					chunk.name === "worker" ? "worker.js" : "assets/[name]-[hash].js",
			},
		},
	},
}));
