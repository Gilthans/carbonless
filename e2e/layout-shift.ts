import type { Page, Route } from "@playwright/test";

/** One layout shift (Chromium's `layout-shift` entry), with what moved. */
export interface Shift {
	/** Its share of the layout shift score. */
	value: number;
	/** The phase the test had named when it happened (`shiftPhase`). */
	phase: string;
	/** The nodes that moved: a short name each, and how far (px). */
	sources: {
		node: string;
		/** Where its visible part was (px from the viewport's top). */
		y: number;
		dy: number;
		dx: number;
		dh: number;
	}[];
}

declare global {
	interface Window {
		__crbShifts?: Shift[];
		__crbShiftPhase?: string;
	}
}

/**
 * Records every layout shift on the page from its first paint (before any
 * script of the page's own), not those right after input. Chromium only
 * (both e2e projects are). Read them with `layoutShifts`.
 */
export async function recordLayoutShifts(page: Page): Promise<void> {
	await page.addInitScript(() => {
		const shifts: Shift[] = [];
		window.__crbShifts = shifts;
		window.__crbShiftPhase = "load";
		// A node's name: tag, test id, the nearest labelled region or
		// test id above it, and a little of its text.
		const name = (node: Node | null): string => {
			if (!node) return "?";
			const el = node instanceof Element ? node : (node.parentElement ?? null);
			if (!el) return node.nodeName;
			const id = el.getAttribute("data-testid");
			const own = `${el.tagName.toLowerCase()}${id ? `[${id}]` : ""}`;
			const near = el.parentElement?.closest(
				"[data-testid],[aria-label],section,header,nav",
			);
			const nearName = near
				? (near.getAttribute("data-testid") ??
					near.getAttribute("aria-label") ??
					near.tagName.toLowerCase())
				: "";
			const text = (el.textContent ?? "").trim().slice(0, 30);
			return `${own}${nearName ? ` in ${nearName}` : ""}${text ? ` "${text}"` : ""}`;
		};
		try {
			new PerformanceObserver((list) => {
				for (const e of list.getEntries()) {
					const entry = e as PerformanceEntry & {
						value: number;
						hadRecentInput: boolean;
						sources?: {
							node: Node | null;
							previousRect: DOMRectReadOnly;
							currentRect: DOMRectReadOnly;
						}[];
					};
					if (entry.hadRecentInput) continue;
					shifts.push({
						value: entry.value,
						phase: window.__crbShiftPhase ?? "",
						sources: (entry.sources ?? []).map((s) => ({
							node: name(s.node),
							y: Math.round(s.previousRect.y),
							dy: Math.round(s.currentRect.y - s.previousRect.y),
							dx: Math.round(s.currentRect.x - s.previousRect.x),
							dh: Math.round(s.currentRect.height - s.previousRect.height),
						})),
					});
				}
			}).observe({ type: "layout-shift", buffered: true });
		} catch {
			// No layout-shift entries in this browser: nothing recorded.
		}
	});
}

/** Names what the page does next: later shifts carry it. */
export async function shiftPhase(page: Page, phase: string): Promise<void> {
	await page.evaluate((p) => {
		window.__crbShiftPhase = p;
	}, phase);
}

/**
 * The shifts so far, once two frames have passed (an entry is reported
 * after the frame it happened in).
 */
export async function layoutShifts(page: Page): Promise<Shift[]> {
	return page.evaluate(async () => {
		for (let i = 0; i < 2; i++) {
			await new Promise((r) => requestAnimationFrame(() => r(null)));
		}
		// Entries queue for the observer's next task.
		await new Promise((r) => setTimeout(r, 0));
		return window.__crbShifts ?? [];
	});
}

/** The shifts' total, and per phase: the score each phase adds. */
export function shiftTotals(shifts: Shift[]): {
	total: number;
	byPhase: Record<string, number>;
} {
	const byPhase: Record<string, number> = {};
	let total = 0;
	for (const s of shifts) {
		total += s.value;
		byPhase[s.phase] = (byPhase[s.phase] ?? 0) + s.value;
	}
	return { total, byPhase };
}

/** A readable list of the shifts, for a failure's message. */
export function describeShifts(shifts: Shift[]): string {
	return shifts
		.map(
			(s) =>
				`${s.phase}: ${s.value.toFixed(4)}\n${s.sources
					.map((x) => `    ${x.node} y=${x.y} dy=${x.dy} dx=${x.dx} dh=${x.dh}`)
					.join("\n")}`,
		)
		.join("\n");
}

/**
 * Holds the page's requests to the review's `/api/<path>` until the
 * returned release() lets them (and later ones) go.
 */
export async function holdApi(
	page: Page,
	path: RegExp,
): Promise<{ held: () => number; release: () => Promise<void> }> {
	const routes: Route[] = [];
	let holding = true;
	await page.route(
		(url) =>
			/^\/api\/r\/[^/]+\//.test(url.pathname) &&
			path.test(url.pathname.replace(/^\/api\/r\/[^/]+/, "")),
		(route) => {
			if (holding) routes.push(route);
			else void route.continue();
		},
	);
	return {
		held: () => routes.length,
		release: async () => {
			holding = false;
			for (const r of routes.splice(0)) await r.continue();
		},
	};
}
