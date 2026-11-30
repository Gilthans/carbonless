/**
 * A fake of the `chrome` APIs the extension uses, for Vitest: install it
 * with `vi.stubGlobal("chrome", fakeChrome())` (and `vi.unstubAllGlobals()`
 * after). Storage is an in-memory `chrome.storage.local`; the
 * declarativeContent constructors keep their options for inspection;
 * events keep their listeners (`fire`); `calls` records the calls that
 * change something, in order.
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

/** A chrome event: listeners added, fired by the test. */
class FakeEvent<A extends unknown[]> {
	readonly listeners: ((...args: A) => unknown)[] = [];
	addListener(fn: (...args: A) => unknown) {
		this.listeners.push(fn);
	}
	fire(...args: A) {
		for (const fn of this.listeners) fn(...args);
	}
}

export function fakeChrome(initial: Record<string, unknown> = {}) {
	const store: Record<string, unknown> = structuredClone(initial);
	const calls: [string, ...unknown[]][] = [];
	const fake = {
		store,
		calls,
		/** Set to make the next storage write reject with this message. */
		failNextSet: null as string | null,
		/** A lastError for removeRules / addRules calls to fail with. */
		ruleErrors: {} as { removeRules?: string; addRules?: string },
		storage: {
			local: {
				async get(keys?: string | string[] | null) {
					if (keys == null) return structuredClone(store);
					const out: Record<string, unknown> = {};
					for (const k of typeof keys === "string" ? [keys] : keys) {
						if (k in store) out[k] = structuredClone(store[k]);
					}
					return out;
				},
				async set(items: Record<string, unknown>) {
					if (fake.failNextSet) {
						const message = fake.failNextSet;
						fake.failNextSet = null;
						throw new Error(message);
					}
					Object.assign(store, structuredClone(items));
				},
				async remove(keys: string | string[]) {
					for (const k of typeof keys === "string" ? [keys] : keys)
						delete store[k];
				},
			},
		},
		declarativeContent: {
			PageStateMatcher: FakePageStateMatcher,
			SetIcon: FakeSetIcon,
			onPageChanged: {
				removeRules(ids: string[], done: () => void) {
					calls.push(["removeRules", ids]);
					fake.callback(done, fake.ruleErrors.removeRules);
				},
				addRules(rules: chrome.events.Rule[], done: () => void) {
					calls.push(["addRules", rules]);
					fake.callback(done, fake.ruleErrors.addRules);
				},
			},
		},
		runtime: {
			lastError: undefined as { message: string } | undefined,
			getURL: (path: string) =>
				`chrome-extension://fakeid/${path.replace(/^\//, "")}`,
			onInstalled: new FakeEvent<[{ reason: string }]>(),
			onStartup: new FakeEvent<[]>(),
		},
		action: { onClicked: new FakeEvent<[chrome.tabs.Tab]>() },
		tabs: {
			async create(props: chrome.tabs.CreateProperties) {
				calls.push(["tabs.create", props]);
				return { id: 1, ...props };
			},
		},
		/** Calls a callback as Chrome does: lastError set only during it. */
		callback(done: () => void, error?: string) {
			queueMicrotask(() => {
				fake.runtime.lastError = error ? { message: error } : undefined;
				try {
					done();
				} finally {
					fake.runtime.lastError = undefined;
				}
			});
		},
	};
	return fake;
}
