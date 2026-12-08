import type { Locator } from "@playwright/test";
import { expect } from "./fixtures";

interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * The avatars in `scope` wear their halo (CAR-407): decoration that's
 * hidden from assistive tech and takes no pointer, and that moves
 * nothing: every avatar, and everything beside it, sits exactly where it
 * would with the halo's box unwrapped. The drawing stays within 4px of
 * the avatar and touches nothing: no text on its line (a name, the "by"
 * before it), no other avatar (nor the viewer's accent ring), no other
 * halo, and never the avatar's own face (every mark clipped to outside
 * it, or outside it). Returns how many avatars it checked.
 */
export async function expectHalos(scope: Locator): Promise<number> {
	const halos = scope.getByTestId("avatar-halo");
	await expect(halos.first()).toBeAttached();
	for (const halo of await halos.all()) {
		await expect(halo).toHaveAttribute("aria-hidden", "true");
		await expect(halo).toHaveCSS("pointer-events", "none");
	}
	const result = await scope.evaluate((root) => {
		// An element's box, or a text node's (a name beside its avatar).
		const box = (el: Node): Box => {
			let r: DOMRect;
			if (el instanceof Element) r = el.getBoundingClientRect();
			else {
				const range = document.createRange();
				range.selectNodeContents(el);
				r = range.getBoundingClientRect();
			}
			return { x: r.x, y: r.y, w: r.width, h: r.height };
		};
		const wraps = [...root.querySelectorAll("[data-testid=haloed]")];
		// What can move: each avatar and its row's other children.
		const watched = wraps.flatMap((w) => {
			const avatar = w.firstElementChild as Element;
			const row = w.parentElement as Element;
			// A neighbouring halo's box goes too: watch its avatar instead.
			const rest = [...row.childNodes].filter(
				(c) => !(c instanceof Element && wraps.includes(c)),
			);
			return [avatar, ...rest];
		});
		const before = watched.map(box);
		// Overlapping by more than half a pixel each way: a rotated petal's
		// client box is its rotated bounding box, ~0.5px wider than the
		// petal itself, so two petals 4px apart would "touch".
		const SLACK = 0.5;
		const hits = (a: Box, b: Box) =>
			Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > SLACK &&
			Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > SLACK;
		// A mark's true box on screen: its outline sampled and mapped through
		// its transforms (a rotated shape's client box is its rotated
		// bounding box's, wider than the shape).
		const markBox = (el: Element): Box => {
			if (!(el instanceof SVGGeometryElement)) return box(el);
			const ctm = el.getScreenCTM();
			const len = el.getTotalLength();
			if (!ctm || !len) return box(el);
			const xs: number[] = [];
			const ys: number[] = [];
			for (let i = 0; i <= 64; i++) {
				const p = el.getPointAtLength((len * i) / 64).matrixTransform(ctm);
				xs.push(p.x);
				ys.push(p.y);
			}
			const x = Math.min(...xs);
			const y = Math.min(...ys);
			return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
		};
		const marksOf = (w: Element) =>
			[...w.querySelectorAll("[data-mark]")].map(markBox);
		// Every avatar in scope; the viewer's with its accent ring (3px).
		const avatars = [
			...root.querySelectorAll(
				"[data-testid=avatar], [data-testid=avatar-fallback], [data-testid^=avatar-]:not([data-testid=avatar-halo])",
			),
		].map((el) => {
			const b = box(el);
			const ring = el.hasAttribute("data-me") ? 3 : 0;
			return {
				el,
				b: {
					x: b.x - ring,
					y: b.y - ring,
					w: b.w + 2 * ring,
					h: b.h + 2 * ring,
				},
			};
		});
		// The text on a halo's line: every non-blank run in its block, as
		// drawn (wrapped runs give a rect per line), the halo's own aside.
		const lineText = (w: Element) => {
			let block = w.parentElement;
			while (block && getComputedStyle(block).display.startsWith("inline"))
				block = block.parentElement;
			const out: { text: string; b: Box }[] = [];
			if (!block) return out;
			const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
			for (let t = walk.nextNode(); t; t = walk.nextNode()) {
				const text = t.textContent ?? "";
				const from = text.search(/\S/);
				if (from < 0 || w.contains(t)) continue;
				const to = text.length - (text.match(/\s*$/)?.[0].length ?? 0);
				const range = document.createRange();
				range.setStart(t, from);
				range.setEnd(t, to);
				for (const r of range.getClientRects())
					out.push({
						text: text.trim(),
						b: { x: r.x, y: r.y, w: r.width, h: r.height },
					});
			}
			return out;
		};
		// The drawing's reach past its avatar, and what it touches: the
		// text on its line, another avatar (the viewer's with its ring),
		// another halo.
		// Each halo's reach past its avatar's box, and how far it may go: the
		// viewer's petals sit outside their 3px accent ring, past the box.
		const reach: { by: number; may: number }[] = [];
		const overlaps: string[] = [];
		for (const w of wraps) {
			const a = box(w);
			const marks = marksOf(w);
			const left = Math.min(...marks.map((m) => m.x));
			const top = Math.min(...marks.map((m) => m.y));
			const right = Math.max(...marks.map((m) => m.x + m.w));
			const bottom = Math.max(...marks.map((m) => m.y + m.h));
			const own = w.firstElementChild as Element;
			const me = own.hasAttribute("data-me");
			reach.push({
				by: Math.max(
					a.x - left,
					a.y - top,
					right - a.x - a.w,
					bottom - a.y - a.h,
				),
				may: me ? 3.5 : 0.5,
			});
			// Never on the face: every mark is clipped to outside a circle at
			// least the avatar's own, or lies wholly outside it (its box's
			// nearest point past the rim).
			const r = a.w / 2;
			for (const el of w.querySelectorAll("[data-mark]")) {
				const clip = el.closest("[data-clip]");
				// The viewer's: outside their accent ring (3px past the rim) too.
				const keep = me ? r + 3 : r;
				if (clip && Number(clip.getAttribute("data-clip")) >= keep) continue;
				const m = markBox(el);
				const cx = a.x + r;
				const cy = a.y + r;
				const nx = Math.max(m.x, Math.min(cx, m.x + m.w));
				const ny = Math.max(m.y, Math.min(cy, m.y + m.h));
				if (Math.hypot(nx - cx, ny - cy) < keep - 0.5)
					overlaps.push(
						`a mark on the face (${own.getAttribute("data-testid")})`,
					);
			}
			const near = [
				...lineText(w),
				...avatars
					.filter((o) => o.el !== own && !own.contains(o.el))
					.map((o) => ({
						text: `avatar ${o.el.getAttribute("data-testid")}`,
						b: o.b,
					})),
				...wraps
					.filter((o) => o !== w)
					.flatMap((o) => marksOf(o).map((b) => ({ text: "another halo", b }))),
			];
			for (const n of near) {
				if (n.b.w === 0 || n.b.h === 0) continue;
				if (marks.some((m) => hits(m, n.b))) overlaps.push(n.text);
			}
		}
		// Unwrap every halo's box: the avatar alone, as before CAR-407.
		const moved = wraps.map((w) => {
			const avatar = w.firstElementChild as Element;
			w.replaceWith(avatar);
			return [w, avatar] as const;
		});
		const after = watched.map(box);
		for (const [w, avatar] of moved) {
			avatar.replaceWith(w);
			w.prepend(avatar);
		}
		const shifted = before.flatMap((b, i) => {
			const a = after[i] as Box;
			const same =
				Math.abs(a.x - b.x) < 0.5 &&
				Math.abs(a.y - b.y) < 0.5 &&
				Math.abs(a.w - b.w) < 0.5 &&
				Math.abs(a.h - b.h) < 0.5;
			return same ? [] : [JSON.stringify({ b, a })];
		});
		return { count: wraps.length, reach, overlaps, shifted };
	});
	expect(result.shifted, "the halo moves nothing").toEqual([]);
	expect(result.overlaps, "the halo covers no neighbour").toEqual([]);
	// The petals stay in the avatar's square (half a pixel for a stroke);
	// the viewer's, outside their ring, within the ring's width past it.
	for (const r of result.reach) expect(r.by).toBeLessThan(r.may);
	return result.count;
}
