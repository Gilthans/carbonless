// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_BUILD_HEADER } from "../shared/pageBuild";
import { fetchJson, StalePageError } from "./api";
import {
	onPageStale,
	ownPageEntry,
	pageStale,
	resetPageStale,
	STALE_PAGE_CODE,
	STALE_PAGE_STATUS,
	staleGuardFetch,
} from "./stalePage";

afterEach(() => resetPageStale());

const OWN = "/assets/index-old.js";
const NEW = "/assets/index-new.js";

/** A server answering `body` as build `server` (none: no header). */
const server = (body: unknown, build: string | null) =>
	vi.fn(
		async (_input: RequestInfo | URL, _init?: RequestInit) =>
			new Response(JSON.stringify(body), {
				headers: build === null ? {} : { [PAGE_BUILD_HEADER]: build },
			}),
	);

describe("staleGuardFetch (CAR-544)", () => {
	it("a read answered by another build is never read: its own status, and the page is stale", async () => {
		// rc.20's rows dropped `openable`: rc.19's code read every row as closed.
		const inner = server({ rows: [{ number: 1, state: "OPEN" }] }, NEW);
		const seen: string[] = [];
		onPageStale((s) => seen.push(s));
		const res = await staleGuardFetch(
			inner,
			OWN,
			() => null,
		)("/api/home/repos/a/b");
		expect(res.status).toBe(STALE_PAGE_STATUS);
		const body = await res.json();
		expect(body.code).toBe(STALE_PAGE_CODE);
		expect(body.rows).toBeUndefined();
		expect(pageStale()).toBe(NEW);
		// Told once, however many answers say so.
		await staleGuardFetch(inner, OWN, () => null)("/api/home");
		expect(seen).toEqual([NEW]);
	});

	it("a write's answer reaches its caller (it is done; a failure would invite another)", async () => {
		const inner = server({ ok: true }, NEW);
		const res = await staleGuardFetch(inner, OWN)("/api/threads", {
			method: "POST",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		expect(pageStale()).toBe(NEW);
	});

	it("the update flow's own reads pass: it says which version is back", async () => {
		const inner = server({ version: "0.3.0" }, NEW);
		for (const path of ["/api/version", "/api/update", "/api/update/notes"]) {
			expect((await staleGuardFetch(inner, OWN)(path)).status, path).toBe(200);
		}
	});

	it("a page already reloaded for that build reads its answers as they come (never refused for good)", async () => {
		const res = await staleGuardFetch(
			server({ a: 1 }, NEW),
			OWN,
			() => NEW,
		)("/api/x");
		expect(await res.json()).toEqual({ a: 1 });
		expect(pageStale()).toBeNull();
	});

	it("fetchJson throws it as a StalePageError, which no handler takes for a refusal (409) or a gone read (410)", async () => {
		vi.stubGlobal(
			"fetch",
			staleGuardFetch(server({ rows: [] }, NEW), OWN, () => null),
		);
		try {
			const error = (await fetchJson("/api/session").catch(
				(e: unknown) => e,
			)) as StalePageError;
			expect(error).toBeInstanceOf(StalePageError);
			expect(error.status).not.toBe(409);
			expect(error.status).not.toBe(410);
			expect(error.status).not.toBe(404);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("the same build, a server that names none, or a page that isn't built: untouched", async () => {
		for (const [build, own] of [
			[OWN, OWN],
			[null, OWN],
			[NEW, null],
		] as const) {
			const res = await staleGuardFetch(server({ a: 1 }, build), own)("/api/x");
			expect(await res.json()).toEqual({ a: 1 });
		}
		expect(pageStale()).toBeNull();
	});
});

describe("ownPageEntry", () => {
	it("is the page's built module entry; none in dev", () => {
		const doc = document.implementation.createHTMLDocument();
		doc.body.innerHTML = `<script type="module" src="/@vite/client"></script><script type="module" src="${OWN}"></script>`;
		expect(ownPageEntry(doc)).toBe(OWN);
		doc.body.innerHTML = '<script type="module" src="/main.tsx"></script>';
		expect(ownPageEntry(doc)).toBeNull();
	});
});
