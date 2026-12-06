/**
 * The toolbar icon's two states (rendered by `pnpm icons` from crb's mark):
 * `default-*` (toned down) everywhere, `lit-*` (gold lines and glow) on a
 * GitHub PR page; `store-*` is the manifest's icon. declarativeContent's
 * SetIcon takes only image data, so the worker draws the icon (iconDraw.ts)
 * onto an OffscreenCanvas, from the 32 px bitmaps loaded here once.
 */
const ICON_SIZE = 32;

const iconPath = (state: "default" | "lit") =>
	`icons/${state}-${ICON_SIZE}.png`;

async function load(state: "default" | "lit"): Promise<ImageBitmap> {
	const res = await fetch(chrome.runtime.getURL(iconPath(state)));
	return createImageBitmap(await res.blob());
}

let bases: Promise<Record<"default" | "lit", ImageBitmap>> | undefined;

/** Both 32 px base bitmaps, fetched once per worker run. */
export function loadBases(): Promise<Record<"default" | "lit", ImageBitmap>> {
	bases ??= Promise.all([load("default"), load("lit")]).then(
		([d, l]) => ({ default: d, lit: l }),
		(e) => {
			bases = undefined;
			throw e;
		},
	);
	return bases;
}
