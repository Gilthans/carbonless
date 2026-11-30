/**
 * A fake of the `chrome` APIs the extension uses, for Vitest: install it
 * with `vi.stubGlobal("chrome", fakeChrome())` (and `vi.unstubAllGlobals()`
 * after). Storage is an in-memory `chrome.storage.local`; the
 * declarativeContent constructors keep their options for inspection.
 */
export class FakePageStateMatcher {
	readonly kind = "PageStateMatcher";
	constructor(
		readonly options: chrome.declarativeContent.PageStateMatcherProperties,
	) {}
}

export class FakeSetIcon {
	readonly kind = "SetIcon";
	constructor(readonly options: unknown) {}
}

export function fakeChrome(initial: Record<string, unknown> = {}) {
	const store: Record<string, unknown> = structuredClone(initial);
	const local = {
		async get(keys?: string | string[] | null) {
			if (keys == null) return structuredClone(store);
			const out: Record<string, unknown> = {};
			for (const k of typeof keys === "string" ? [keys] : keys) {
				if (k in store) out[k] = structuredClone(store[k]);
			}
			return out;
		},
		async set(items: Record<string, unknown>) {
			Object.assign(store, structuredClone(items));
		},
		async remove(keys: string | string[]) {
			for (const k of typeof keys === "string" ? [keys] : keys) delete store[k];
		},
	};
	return {
		store,
		storage: { local },
		declarativeContent: {
			PageStateMatcher: FakePageStateMatcher,
			SetIcon: FakeSetIcon,
		},
		runtime: {
			getURL: (path: string) =>
				`chrome-extension://fakeid/${path.replace(/^\//, "")}`,
		},
	};
}
