/**
 * A fake of the `chrome` APIs the extension uses, for Vitest: install it
 * with `vi.stubGlobal("chrome", fakeChrome())` (and `vi.unstubAllGlobals()`
 * after). Storage is an in-memory `chrome.storage.local`; the
 * declarativeContent constructors keep their options for inspection;
 * events keep their listeners (`fire`); `calls` records the calls that
 * change something, in order. `runtime.sendMessage` reaches the
 * `runtime.onMessage` listeners (a loaded worker's) as Chrome does and
 * resolves with what one of them answers; `updateChecks` queues what
 * `requestUpdateCheck` resolves to (an Error rejects); `badge` and `menus`
 * hold the action's badge and the context menu as they stand.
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

type OnMessage = (
	message: unknown,
	sender: chrome.runtime.MessageSender,
	sendResponse: (response: unknown) => void,
) => unknown;

type UpdateCheck = "update_available" | "no_update" | "throttled" | Error;

export function fakeChrome(
	initial: Record<string, unknown> = {},
	sessionInitial: Record<string, unknown> = {},
) {
	const store: Record<string, unknown> = structuredClone(initial);
	const calls: [string, ...unknown[]][] = [];
	const fake = {
		store,
		calls,
		/** Set to make the next storage write reject with this message. */
		failNextSet: null as string | null,
		/** A lastError for removeRules / addRules calls to fail with. */
		ruleErrors: {} as { removeRules?: string; addRules?: string },
		/** The installed version (`runtime.getManifest().version`). */
		version: "0.1.0",
		/** What the next `requestUpdateCheck` calls give, in order (a promise holds it). */
		updateChecks: [] as (UpdateCheck | Promise<UpdateCheck>)[],
		/** The action's badge and title as last set. */
		badge: { text: "", title: "", color: "", textColor: "" },
		/** The context menu items as they stand, by id. */
		menus: new Map<string, chrome.contextMenus.CreateProperties>(),
		/** `chrome.storage.session`'s items, as `store` is `local`'s. */
		session: structuredClone(sessionInitial) as Record<string, unknown>,
		/** Alarms by name, as `alarms.create` set them. */
		alarmInfos: new Map<string, chrome.alarms.AlarmCreateInfo>(),
		/** The icons `action.setIcon` was given, in order. */
		icons: [] as unknown[],
		storage: {
			onChanged: new FakeEvent<
				[Record<string, chrome.storage.StorageChange>, string]
			>(),
			session: {
				async get(keys?: string | string[] | null) {
					const all = fake.session;
					if (keys == null) return structuredClone(all);
					const out: Record<string, unknown> = {};
					for (const k of typeof keys === "string" ? [keys] : keys) {
						if (k in all) out[k] = structuredClone(all[k]);
					}
					return out;
				},
				async set(items: Record<string, unknown>) {
					Object.assign(fake.session, structuredClone(items));
				},
				async remove(keys: string | string[]) {
					for (const k of typeof keys === "string" ? [keys] : keys)
						delete fake.session[k];
				},
			},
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
			id: "fakeid",
			getURL: (path: string) =>
				`chrome-extension://fakeid/${path.replace(/^\//, "")}`,
			getManifest: () => ({ version: fake.version }),
			onInstalled: new FakeEvent<
				[{ reason: string; previousVersion?: string }]
			>(),
			onStartup: new FakeEvent<[]>(),
			onUpdateAvailable: new FakeEvent<[{ version: string }]>(),
			onMessage: new FakeEvent<Parameters<OnMessage>>(),
			async requestUpdateCheck() {
				calls.push(["requestUpdateCheck"]);
				const next = await (fake.updateChecks.shift() ?? "no_update");
				if (next instanceof Error) throw next;
				return { status: next };
			},
			reload() {
				calls.push(["runtime.reload"]);
			},
			/**
			 * sendMessage from an extension page to the worker; `sender`
			 * stands in for another extension's (Chrome never delivers those
			 * to onMessage, but the worker checks anyway).
			 */
			sendMessage(
				message: unknown,
				sender: chrome.runtime.MessageSender = {
					id: "fakeid",
					url: "chrome-extension://fakeid/bridge.html",
				},
			): Promise<unknown> {
				calls.push(["runtime.sendMessage", message]);
				const listeners = fake.runtime.onMessage.listeners as OnMessage[];
				return new Promise((resolve, reject) => {
					let answering = false;
					for (const fn of listeners) {
						if (fn(structuredClone(message), sender, resolve) === true)
							answering = true;
					}
					if (!answering)
						reject(
							new Error(
								"Could not establish connection. Receiving end does not exist.",
							),
						);
				});
			},
		},
		action: {
			onClicked: new FakeEvent<[chrome.tabs.Tab]>(),
			async setBadgeText({ text }: { text: string }) {
				calls.push(["setBadgeText", text]);
				fake.badge.text = text;
			},
			async setBadgeBackgroundColor({ color }: { color: string }) {
				fake.badge.color = color;
			},
			async setBadgeTextColor({ color }: { color: string }) {
				fake.badge.textColor = color;
			},
			async setIcon(details: unknown) {
				calls.push(["setIcon", details]);
				fake.icons.push(details);
			},
			async setTitle({ title }: { title: string }) {
				fake.badge.title = title;
			},
		},
		alarms: {
			onAlarm: new FakeEvent<[chrome.alarms.Alarm]>(),
			async create(name: string, info: chrome.alarms.AlarmCreateInfo) {
				calls.push(["alarms.create", name, info]);
				fake.alarmInfos.set(name, info);
			},
			async clear(name: string) {
				calls.push(["alarms.clear", name]);
				return fake.alarmInfos.delete(name);
			},
		},
		contextMenus: {
			onClicked: new FakeEvent<[chrome.contextMenus.OnClickData]>(),
			async removeAll() {
				calls.push(["contextMenus.removeAll"]);
				fake.menus.clear();
			},
			create(props: chrome.contextMenus.CreateProperties, done?: () => void) {
				calls.push(["contextMenus.create", props]);
				const id = String(props.id);
				const error = fake.menus.has(id)
					? `Cannot create item with duplicate id ${id}`
					: undefined;
				if (!error) fake.menus.set(id, props);
				if (done) fake.callback(done, error);
				return id;
			},
			update(
				id: string,
				props: Omit<chrome.contextMenus.CreateProperties, "id">,
				done?: () => void,
			) {
				calls.push(["contextMenus.update", id, props]);
				const item = fake.menus.get(id);
				const error = item ? undefined : `Cannot find menu item with id ${id}`;
				if (item) fake.menus.set(id, { ...item, ...props } as typeof item);
				if (done) fake.callback(done, error);
			},
		},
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
