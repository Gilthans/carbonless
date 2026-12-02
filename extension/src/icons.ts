/**
 * The toolbar icon's two states (rendered by `pnpm icons` from crb's mark):
 * `default-*` (toned down) everywhere, `lit-*` (gold lines and glow) on a
 * GitHub PR page; `store-*` is the manifest's icon. declarativeContent's
 * SetIcon takes only image data, so the worker draws the lit PNGs onto an
 * OffscreenCanvas.
 */
const ICON_SIZES = [16, 32] as const;

const iconPath = (state: "default" | "lit", size: number) =>
	`icons/${state}-${size}.png`;

async function draw(size: number): Promise<ImageData> {
	const res = await fetch(chrome.runtime.getURL(iconPath("lit", size)));
	const bitmap = await createImageBitmap(await res.blob());
	const canvas = new OffscreenCanvas(size, size);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.drawImage(bitmap, 0, 0, size, size);
	return ctx.getImageData(0, 0, size, size);
}

/** The lit icon as SetIcon's `imageData`, per size. */
export async function litImageData(): Promise<Record<string, ImageData>> {
	const out: Record<string, ImageData> = {};
	for (const size of ICON_SIZES) out[size] = await draw(size);
	return out;
}
