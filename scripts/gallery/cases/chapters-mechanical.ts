import { code, defineCase, type Files } from "../case";

/**
 * CAR-540: a PR that is mostly one mechanical edit. Every call of
 * `fetchJson(url, init)` (41 files, 125 calls) becomes a call of the new
 * client's `http.get/post/patch/delete(url, body)`; the client itself
 * (timeouts, retries, typed errors) and its tests are the real change. A
 * good split reads the client first and keeps the call sites together in
 * the closed view (their own chapter, or a section of Housekeeping). One push, no marks: the viewer's agent splits it.
 */

/** A resource module: its URL segment, plural type name, singular type name. */
const RESOURCES: readonly [string, string, string][] = [
	["invoices", "Invoices", "Invoice"],
	["customers", "Customers", "Customer"],
	["orders", "Orders", "Order"],
	["products", "Products", "Product"],
	["payments", "Payments", "Payment"],
	["refunds", "Refunds", "Refund"],
	["shipments", "Shipments", "Shipment"],
	["warehouses", "Warehouses", "Warehouse"],
	["suppliers", "Suppliers", "Supplier"],
	["coupons", "Coupons", "Coupon"],
	["carts", "Carts", "Cart"],
	["reviews", "Reviews", "Review"],
	["categories", "Categories", "Category"],
	["brands", "Brands", "Brand"],
	["employees", "Employees", "Employee"],
	["teams", "Teams", "Team"],
	["projects", "Projects", "Project"],
	["tasks", "Tasks", "Task"],
	["comments", "Comments", "Comment"],
	["attachments", "Attachments", "Attachment"],
	["notifications", "Notifications", "Notification"],
	["webhooks", "Webhooks", "Webhook"],
	["api-keys", "ApiKeys", "ApiKey"],
	["sessions", "Sessions", "Session"],
	["roles", "Roles", "Role"],
	["permissions", "Permissions", "Permission"],
	["audit-logs", "AuditLogs", "AuditLog"],
	["reports", "Reports", "Report"],
	["exports", "Exports", "Export"],
	["imports", "Imports", "Import"],
	["subscriptions", "Subscriptions", "Subscription"],
	["plans", "Plans", "Plan"],
	["tax-rates", "TaxRates", "TaxRate"],
	["currencies", "Currencies", "Currency"],
	["regions", "Regions", "Region"],
	["stores", "Stores", "Store"],
	["gift-cards", "GiftCards", "GiftCard"],
	["returns", "Returns", "Return"],
	["tickets", "Tickets", "Ticket"],
	["tags", "Tags", "Tag"],
];

const camel = (segment: string) =>
	segment.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/**
 * One resource's API module, before (`fetchJson`) or after (`http`). Which
 * calls a module has varies by its place in the list, as real modules do.
 */
function resource(i: number, after: boolean): string {
	const [seg, plural, one] = RESOURCES[i] as [string, string, string];
	const url = `"/api/${seg}"`;
	const byId = `"/api/${seg}/" + encodeURIComponent(id)`;
	const creates = i % 2 === 0;
	const updates = i % 5 === 0;
	const deletes = i % 3 === 0;
	const types = [one, ...(creates ? [`New${one}`] : [])].join(", ");
	const lines: string[] = [
		after
			? 'import { http } from "../http/client";'
			: 'import { fetchJson } from "../http/fetchJson";',
		`import type { ${types} } from "../types";`,
		"",
		`export function list${plural}(): Promise<${one}[]> {`,
		after
			? `  return http.get<${one}[]>(${url});`
			: `  return fetchJson(${url});`,
		"}",
		"",
		`export function get${one}(id: string): Promise<${one}> {`,
		after
			? `  return http.get<${one}>(${byId});`
			: `  return fetchJson(${byId});`,
		"}",
	];
	if (creates) {
		lines.push(
			"",
			`export function create${one}(input: New${one}): Promise<${one}> {`,
			after
				? `  return http.post<${one}>(${url}, input);`
				: `  return fetchJson(${url}, { method: "POST", body: JSON.stringify(input) });`,
			"}",
		);
	}
	if (updates) {
		lines.push(
			"",
			`export function update${one}(id: string, patch: Partial<${one}>): Promise<${one}> {`,
			after
				? `  return http.patch<${one}>(${byId}, patch);`
				: `  return fetchJson(${byId}, { method: "PATCH", body: JSON.stringify(patch) });`,
			"}",
		);
	}
	if (deletes) {
		lines.push(
			"",
			`export function delete${one}(id: string): Promise<void> {`,
			after
				? `  return http.delete(${byId});`
				: `  return fetchJson(${byId}, { method: "DELETE" });`,
			"}",
		);
	}
	return `${lines.join("\n")}\n`;
}

const TYPES = `${RESOURCES.map(([, , one], i) => {
	const fields = [
		"  id: string;",
		`  name: string;`,
		"  createdAt: string;",
		...(i % 4 === 0 ? ["  archived: boolean;"] : []),
	];
	const own = `export interface ${one} {\n${fields.join("\n")}\n}\n`;
	return i % 2 === 0
		? `${own}\nexport type New${one} = Omit<${one}, "id" | "createdAt">;\n`
		: own;
}).join("\n")}`;

const dashboard = (after: boolean) => {
	const call = after
		? (t: string, u: string) => `    http.get<${t}>("${u}"),`
		: (t: string, u: string) => `    fetchJson<${t}>("${u}"),`;
	return code`
${after ? 'import { http } from "../http/client";' : 'import { fetchJson } from "../http/fetchJson";'}
import type { Order, Report, Ticket } from "../types";

export async function loadDashboard() {
  const [orders, tickets, summary] = await Promise.all([
${call("Order[]", "/api/orders?status=open")}
${call("Ticket[]", "/api/tickets?assignee=me")}
${call("Report", "/api/reports/summary")}
  ]);
  return { orders, tickets, summary };
}
`;
};

const FETCH_JSON = code`
/** Fetches \`url\` and parses its JSON body; throws on a status over 299. */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    throw new Error("HTTP " + res.status + " for " + url);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
`;

const CLIENT = code`
/**
 * The API client: JSON in and out, a timeout on every request, and a
 * retry for a GET that meets a 502, 503 or 504 (a deploy rolling
 * through). A failed request throws an HttpError with its status, so a
 * caller can tell "not found" from "the server is down".
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: unknown,
  ) {
    super("HTTP " + status + " for " + url);
  }
}

export interface ClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  retries?: number;
  fetch?: typeof fetch;
}

const RETRYABLE = new Set([502, 503, 504]);

export function createClient(options: ClientOptions = {}) {
  const {
    baseUrl = "",
    timeoutMs = 10_000,
    retries = 2,
    fetch: doFetch = fetch,
  } = options;

  async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const attempts = method === "GET" ? retries + 1 : 1;
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const res = await doFetch(baseUrl + url, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        if (res.status === 204) return undefined as T;
        return (await res.json()) as T;
      }
      last = new HttpError(res.status, url, await res.json().catch(() => null));
      if (!RETRYABLE.has(res.status)) break;
    }
    throw last;
  }

  return {
    get: <T>(url: string) => request<T>("GET", url),
    post: <T>(url: string, body: unknown) => request<T>("POST", url, body),
    patch: <T>(url: string, body: unknown) => request<T>("PATCH", url, body),
    delete: (url: string) => request<void>("DELETE", url),
  };
}

export const http = createClient();
`;

const CLIENT_TEST = code`
import { describe, expect, it, vi } from "vitest";
import { createClient, HttpError } from "./client";

const reply = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status });

describe("http client", () => {
  it("sends JSON and parses the answer", async () => {
    const fetch = vi.fn(async () => reply(200, { id: "1" }));
    const http = createClient({ baseUrl: "https://api.test", fetch });
    await expect(http.post("/api/tags", { name: "a" })).resolves.toEqual({ id: "1" });
    expect(fetch).toHaveBeenCalledWith(
      "https://api.test/api/tags",
      expect.objectContaining({ method: "POST", body: '{"name":"a"}' }),
    );
  });

  it("retries a GET on a 503, up to its retries", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(200, []));
    const http = createClient({ fetch, retries: 2 });
    await expect(http.get("/api/tags")).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("never retries a write", async () => {
    const fetch = vi.fn(async () => reply(503));
    const http = createClient({ fetch, retries: 2 });
    await expect(http.post("/api/tags", {})).rejects.toBeInstanceOf(HttpError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("throws the status and body of a 404 at once", async () => {
    const fetch = vi.fn(async () => reply(404, { error: "no such tag" }));
    const http = createClient({ fetch });
    await expect(http.get("/api/tags/x")).rejects.toMatchObject({
      status: 404,
      body: { error: "no such tag" },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("answers a 204 with nothing", async () => {
    const http = createClient({ fetch: vi.fn(async () => reply(204)) });
    await expect(http.delete("/api/tags/x")).resolves.toBeUndefined();
  });
});
`;

const PACKAGE = code`
{
  "name": "storefront-admin",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc -p .",
    "test": "vitest run"
  },
  "devDependencies": {
    "typescript": "^5.6.0",
    "vitest": "^2.1.0"
  }
}
`;

const modules = (after: boolean): Files =>
	Object.fromEntries(
		RESOURCES.map(([seg], i) => [
			`src/api/${camel(seg)}.ts`,
			resource(i, after),
		]),
	);

const BODY = `**A PR that is mostly one mechanical edit: the closed view.**

| Part | Files | What it does |
| --- | --- | --- |
| The edit | 41 | Every \`fetchJson(url, init)\` call (125 of them, in \`src/api/*.ts\` and \`src/pages/dashboard.ts\`) becomes \`http.get/post/patch/delete(url, body)\`, and each file's import with it. |
| The real change | 3 | \`src/http/client.ts\`: a client with a timeout, retries for a GET on 502/503/504 and an \`HttpError\` with the status; its tests; \`fetchJson.ts\` deleted. |

**What to ask:** Overview → **Split into chapters**, and send "Split this PR into chapters." as it stands.

**What to look at after**

| Where | What a good split shows |
| --- | --- |
| The strip | The client first; the call sites after it, as a chapter of their own or under **Housekeeping**, last (the guide counts a signature change rippling through callers as Housekeeping). How many chapters is the agent's call. |
| The client's chapter | An ordinary chapter: its page opens on its first file; the tests carry the flask, next to the client. |
| The call sites | Together, in **the closed view**, as a chapter or as a section of Housekeeping: the card carries the looped arrows and one line that says what the edit is and how it was checked. The page opens no file and its files start folded; each is a row with its own tick, and finishing one doesn't open the next. |
| All | Unchanged: every file by folder, each with its chapter's chip, the same count as before the split. |

Ticking the call sites costs one tick per file (41): a chapter has no tick of its own.

Built with \`pnpm gallery-case chapters-mechanical\` (carbonless, \`scripts/gallery/cases/chapters-mechanical.ts\`).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`;

export default defineCase({
	name: "chapters-mechanical",
	title:
		"chapters-mechanical: one edit at 125 call sites, and the change it serves",
	readme:
		"Chapters for a PR that is mostly one mechanical edit (CAR-540): `fetchJson(…)` becomes `http.get/post/…(…)` at 125 call sites in 41 files, beside the new client and its tests. Split it with your agent: the client is read first, as an ordinary chapter; the call sites sit together in the closed view (looped arrows, one line on what was checked, files folded, a tick per file), as their own chapter or a section of Housekeeping.",
	base: {
		message: "storefront-admin: API modules",
		files: {
			"package.json": PACKAGE,
			"src/types.ts": TYPES,
			"src/http/fetchJson.ts": FETCH_JSON,
			"src/pages/dashboard.ts": dashboard(false),
			...modules(false),
		},
	},
	patchsets: [
		{
			message: "An API client with timeouts and retries, at every call site",
			files: {
				"src/http/client.ts": CLIENT,
				"src/http/client.test.ts": CLIENT_TEST,
				"src/http/fetchJson.ts": null,
				"src/pages/dashboard.ts": dashboard(true),
				...modules(true),
			},
		},
	],
	body: BODY,
});
