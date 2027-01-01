import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DRIED_COLORS } from "./brand/splashShapes";
import { SYNTAX, syntaxTheme } from "./files/syntaxTheme";

/** The color tokens, read from index.css's @theme block. */
const css = readFileSync(resolve(import.meta.dirname, "index.css"), "utf8");
const TOKENS = Object.fromEntries(
	[...css.matchAll(/--color-([a-z0-9-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [
		m[1],
		m[2],
	]),
) as Record<string, string>;

const token = (name: string): string => {
	const value = TOKENS[name];
	if (!value) throw new Error(`no --color-${name} in index.css`);
	return value;
};

const rgb = (hex: string) =>
	[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

function luminance(hex: string): number {
	const [r = 0, g = 0, b = 0] = rgb(hex).map((v) => {
		const c = v / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

/** `fg` at `alpha` over `bg`, like Tailwind's `bg-x/10` on a surface. */
function over(fg: string, alpha: number, bg: string): string {
	const f = rgb(fg);
	const b = rgb(bg);
	return `#${f
		.map((v, i) =>
			Math.round(v * alpha + (b[i] ?? 0) * (1 - alpha))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;
}

const SURFACES = ["canvas", "surface", "raised"];

/** Hue in degrees, and the circular distance between two hues. */
function hue(hex: string): number {
	const [r = 0, g = 0, b = 0] = rgb(hex).map((v) => v / 255);
	const max = Math.max(r, g, b);
	const d = max - Math.min(r, g, b);
	if (d === 0) return 0;
	const h =
		max === r
			? ((g - b) / d) % 6
			: max === g
				? (b - r) / d + 2
				: (r - g) / d + 4;
	return (h * 60 + 360) % 360;
}
/** How far from grey, 0 to 1. */
const chroma = (hex: string) => {
	const c = rgb(hex);
	return (Math.max(...c) - Math.min(...c)) / 255;
};
const hueGap = (a: string, b: string) => {
	const d = Math.abs(hue(a) - hue(b));
	return Math.min(d, 360 - d);
};

/** OKLab (L, a, b): a perceptual space, where distance is how different two colours look. */
function oklab(hex: string): [number, number, number] {
	const [r = 0, g = 0, b = 0] = rgb(hex).map((v) => {
		const c = v / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	];
}
/** How different two colours look: OKLab distance, ×100 (about 1 is just noticeable). */
const deltaE = (x: string, y: string) => {
	const [a, b] = [oklab(x), oklab(y)];
	return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) * 100;
};
/** OKLCH chroma and hue (degrees). */
const oklch = (hex: string) => {
	const [, a, b] = oklab(hex);
	return {
		c: Math.hypot(a, b),
		h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360,
	};
};
const GREY_MAX = 0.026;
const HUED_MIN = 0.051;
/**
 * Why a person tint (wash or edge) could pass for the agent's, or null:
 * neither plainly grey nor plainly hued; hued within 40° of OKLCH hue of
 * the agent's teal; or, grey or not, within 4 (OKLab ×100) of the agent's
 * wash or edge.
 */
function agentClash(
	person: string,
	agent: { wash: string; edge: string },
): string | null {
	const { c, h } = oklch(person);
	if (c > GREY_MAX && c < HUED_MIN) return `chroma ${c.toFixed(3)}`;
	if (c >= HUED_MIN) {
		const d = Math.abs(h - oklch(agent.wash).h);
		if (Math.min(d, 360 - d) < 40) return `hue ${h.toFixed(0)}°`;
	}
	const near = Math.min(deltaE(person, agent.wash), deltaE(person, agent.edge));
	return near < 4 ? `ΔE ${near.toFixed(1)}` : null;
}

describe("color tokens", () => {
	it("text reads at 4.5:1 on every surface", () => {
		for (const text of ["ink", "ink-soft", "muted", "faint", "label", "link"]) {
			for (const bg of [...SURFACES, "overlay", "band"]) {
				expect(
					contrast(token(text), token(bg)),
					`${text} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("the Rendered view's own strikethrough reads on the word marks and the page (CAR-167)", () => {
		// markdownView.css: content ~~x~~ in its own color, inside an added
		// or removed word mark, or on the document.
		const view = readFileSync(
			resolve(import.meta.dirname, "files/renderers/markdown/markdownView.css"),
			"utf8",
		);
		const rule =
			/del:not\(\.md-del\), s, strike\) \{[^}]*?color: var\(--color-([a-z0-9-]+)\)/.exec(
				view,
			);
		const text = rule?.[1] ?? "missing";
		for (const bg of ["add-word", "del-word", "surface"]) {
			expect(
				contrast(token(text), token(bg)),
				`${text} on ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("the Rendered view fades a removed picture, never a placeholder's words (CAR-167)", () => {
		// markdownView.css: a faded placeholder's alt and path would read
		// below 4.5:1; only an img may take an opacity.
		const view = readFileSync(
			resolve(import.meta.dirname, "files/renderers/markdown/markdownView.css"),
			"utf8",
		).replace(/\/\*[\s\S]*?\*\//g, "");
		const faded = [...view.matchAll(/([^{}]+)\{[^}]*\bopacity:/g)].map((m) =>
			(m[1] ?? "").trim(),
		);
		expect(faded.length).toBeGreaterThan(0);
		for (const selector of faded) {
			expect(selector).not.toMatch(/md-local-image|md-remote-image|md-image/);
		}
	});

	it("the thread band sits between the surface and the raised comment", () => {
		// Thread-group bands and card headers: a step up from the surface,
		// below the comment's raised surface and the section's title band.
		const l = (name: string) => luminance(token(name));
		expect(l("band")).toBeGreaterThan(l("surface"));
		expect(l("band")).toBeLessThan(l("raised"));
		// Their status icons and the accent on a hint.
		for (const tone of ["ok", "warn", "accent", "label"]) {
			expect(
				contrast(token(tone), token("band")),
				`${tone} on band`,
			).toBeGreaterThanOrEqual(4.5);
		}
		// A badge (tone/10) inside a card header.
		for (const tone of ["ok", "bad", "warn", "done"]) {
			expect(
				contrast(token(tone), over(token(tone), 0.1, token("band"))),
				`${tone} badge on band`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("a thread bubble's count and icons read closed and opened", () => {
		// ThreadBubble: a raised pill, pressed while open; the check (ok),
		// the alert and the your-turn dot (warn) on both.
		for (const bg of ["raised", "pressed"]) {
			for (const text of ["ink", "ink-soft", "muted"]) {
				expect(
					contrast(token(text), token(bg)),
					`${text} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
			for (const icon of ["ok", "warn"]) {
				expect(
					contrast(token(icon), token(bg)),
					`${icon} on ${bg}`,
				).toBeGreaterThanOrEqual(3);
			}
			expect(
				contrast(token("accent"), token(bg)),
				`the open border on ${bg}`,
			).toBeGreaterThanOrEqual(3);
		}
	});

	it("a commented line's tinted numbers read at 4.5:1 and its stripe stands out", () => {
		// thread-mark: accent at 20% over the number cells' own background.
		const numbers: [string, string][] = [
			["faint", "code"],
			["add-ink", "add-gutter"],
			["del-ink", "del-gutter"],
			["add-ink", "add-done"],
			["del-ink", "del-done"],
		];
		for (const [text, bg] of numbers) {
			expect(
				contrast(token(text), over(token("accent"), 0.2, token(bg))),
				`${text} on accent/20 over ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
		// The 3px stripe at the code's edge, over the 8% wash on each row kind.
		for (const bg of ["code", "add", "del", "add-done", "del-done"]) {
			expect(
				contrast(token("accent"), over(token("accent"), 0.08, token(bg))),
				`stripe on ${bg}`,
			).toBeGreaterThanOrEqual(3);
		}
	});

	it("a thread's exact span (span-mark) keeps every code color at 4.5:1 and its underline shows", () => {
		// Opaque: the same over context, added and deleted rows.
		const back = token("span");
		for (const fg of ["code-ink", "faint", "add-ink", "del-ink"]) {
			expect(contrast(token(fg), back), `${fg} on span`).toBeGreaterThanOrEqual(
				4.5,
			);
		}
		for (const [name, color] of Object.entries(SYNTAX)) {
			expect(contrast(color, back), `${name} on span`).toBeGreaterThanOrEqual(
				4.5,
			);
		}
		expect(contrast(token("accent"), back)).toBeGreaterThanOrEqual(3);
		// It stands apart from the lines' own wash on every row kind.
		for (const bg of ["code", "add", "del", "add-done", "del-done"]) {
			const row = over(token("accent"), 0.08, token(bg));
			const dist = Math.hypot(
				...rgb(back).map((v, i) => v - (rgb(row)[i] ?? 0)),
			);
			expect(dist, `span apart from ${bg}`).toBeGreaterThan(40);
		}
	});

	it("a find hit (find-mark) keeps every code color at 4.5:1 and stands apart from span-mark and the row washes", () => {
		const back = token("find");
		for (const fg of ["code-ink", "faint", "add-ink", "del-ink"]) {
			expect(contrast(token(fg), back), `${fg} on find`).toBeGreaterThanOrEqual(
				4.5,
			);
		}
		for (const [name, color] of Object.entries(SYNTAX)) {
			expect(contrast(color, back), `${name} on find`).toBeGreaterThanOrEqual(
				4.5,
			);
		}
		const apart = (other: number[]) =>
			Math.hypot(...rgb(back).map((v, i) => v - (other[i] ?? 0)));
		expect(apart(rgb(token("span"))), "find apart from span").toBeGreaterThan(
			40,
		);
		for (const bg of ["code", "add", "del", "add-done", "del-done"]) {
			const row = over(token("accent"), 0.08, token(bg));
			expect(apart(rgb(row)), `find apart from ${bg}`).toBeGreaterThan(40);
		}
	});

	it("the current find hit (find-current) reads canvas on orange at 4.5:1", () => {
		expect(contrast(token("canvas"), token("orange"))).toBeGreaterThanOrEqual(
			4.5,
		);
	});

	it("picked line numbers (line-picked, accent/35) read at 4.5:1", () => {
		for (const bg of [
			"code",
			"add-gutter",
			"del-gutter",
			"add-done",
			"del-done",
		]) {
			expect(
				contrast(token("ink"), over(token("accent"), 0.35, token(bg))),
				`ink on accent/35 over ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("a thread's comments error keeps its Retry link at 4.5:1", () => {
		// Conversation: the bad/10 notice over the card's surface.
		const tint = over(token("bad"), 0.1, token("surface"));
		expect(
			contrast(token("link"), tint),
			"link on bad/10 over surface",
		).toBeGreaterThanOrEqual(4.5);
	});

	it("status text and icons read at 4.5:1 on surfaces", () => {
		for (const text of ["ok", "bad", "warn", "done", "accent"]) {
			for (const bg of SURFACES) {
				expect(
					contrast(token(text), token(bg)),
					`${text} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("tinted badges and notices keep their text at 4.5:1", () => {
		// Badge: tone/10 over the section surface; notices over the canvas.
		for (const tone of ["ok", "bad", "warn", "done"]) {
			for (const bg of ["surface", "canvas"]) {
				const tint = over(token(tone), 0.1, token(bg));
				expect(
					contrast(token(tone), tint),
					`${tone} on ${tone}/10 over ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
		for (const [tone, text] of [
			["warn", "ink"],
			["accent", "ink"],
			["crossed", "done"],
		] as const) {
			const tint = over(token(tone), 0.2, token("surface"));
			expect(
				contrast(token(text), tint),
				`${text} on ${tone}/20`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("the save notices keep their text and icons at 4.5:1", () => {
		// SyncNotices: tone/10 over an opaque raised card.
		for (const [tone, texts] of [
			["warn", ["ink", "muted", "warn"]],
			["bad", ["ink", "bad", "ink-soft"]],
		] as const) {
			const tint = over(token(tone), 0.1, token("raised"));
			for (const text of texts) {
				expect(
					contrast(token(text), tint),
					`${text} on ${tone}/10 over raised`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("thread write notices, warnings and the reply box read at 4.5:1", () => {
		// SyncNotices' thread writes: the "Open on GitHub" link on bad/10
		// over raised.
		expect(
			contrast(token("link"), over(token("bad"), 0.1, token("raised"))),
			"link on bad/10 over raised",
		).toBeGreaterThanOrEqual(4.5);
		// WriteWarnings: warn/10 over the section's surface; ink text, the
		// link, and the warn icon.
		const warning = over(token("warn"), 0.1, token("surface"));
		for (const text of ["ink", "link", "warn"]) {
			expect(
				contrast(token(text), warning),
				`${text} on warn/10 over surface`,
			).toBeGreaterThanOrEqual(4.5);
		}
		// ReplyBox: text and placeholder on raised; its Send icon (link) on
		// the card surface and the Files row canvas, faint while disabled.
		for (const text of ["ink", "faint"]) {
			expect(
				contrast(token(text), token("raised")),
				`${text} on raised`,
			).toBeGreaterThanOrEqual(4.5);
		}
		for (const bg of ["surface", "canvas", "overlay"]) {
			expect(
				contrast(token("link"), token(bg)),
				`link on ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
		// OrphanDraft's Discard (bad) and the header's muted text, on band
		// and on an overlay hover.
		for (const icon of ["ok", "muted", "bad", "ink-soft"]) {
			for (const bg of ["band", "overlay"]) {
				expect(
					contrast(token(icon), token(bg)),
					`${icon} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("the Resolve button reads at 4.5:1 wherever a thread opens", () => {
		// ResolveButton: Resolve is ok text on ok/10 (ok/20 hovered), Unresolve
		// ink-soft (ink hovered, on overlay), on an Overview card (surface)
		// and in Files changed (a surface card on the canvas row).
		for (const bg of ["surface", "canvas"]) {
			for (const alpha of [0.1, 0.2]) {
				expect(
					contrast(token("ok"), over(token("ok"), alpha, token(bg))),
					`ok on ok/${alpha * 100} over ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
			expect(
				contrast(token("ink-soft"), token(bg)),
				`ink-soft on ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
			// Its outline: ok/60 for Resolve, line-strong for Unresolve.
			expect(
				contrast(over(token("ok"), 0.6, token(bg)), token(bg)),
				`ok/60 outline on ${bg}`,
			).toBeGreaterThanOrEqual(3);
		}
		expect(contrast(token("ink"), token("overlay"))).toBeGreaterThanOrEqual(
			4.5,
		);
	});

	it("each person's tint keeps comment text at 4.5:1 and stays clear of add, delete and warn", () => {
		const people = Object.keys(TOKENS).filter((n) => /^person-\d+$/.test(n));
		expect(people.length).toBeGreaterThanOrEqual(7);
		// The deleted/failing reds well clear; the add/ok green and the
		// warn yellow clear.
		const conventions: [string, number][] = [
			["del", 40],
			["del-ink", 40],
			["bad", 40],
			["add", 25],
			["add-ink", 25],
			["ok", 25],
			["warn", 25],
		];
		for (const wash of people) {
			const edge = `${wash}-edge`;
			// GitHub's text on the wash: body, names, quotes, links.
			for (const text of ["ink", "ink-soft", "muted", "faint", "link"]) {
				expect(
					contrast(token(text), token(wash)),
					`${text} on ${wash}`,
				).toBeGreaterThanOrEqual(4.5);
			}
			// The avatar fallback's initial on the edge color.
			expect(
				contrast(token("ink"), token(edge)),
				`ink on ${edge}`,
			).toBeGreaterThanOrEqual(4.5);
			// A tint, not a new surface: apart from raised, but quietly.
			const step = contrast(token(wash), token("raised"));
			expect(step, `${wash} vs raised`).toBeGreaterThan(1.1);
			expect(step, `${wash} vs raised`).toBeLessThan(1.5);
			// Hued ones away from the conventions' hues; a near-grey (stone)
			// has no hue to be taken for one.
			for (const c of [wash, edge].filter((c) => chroma(token(c)) >= 0.1)) {
				for (const [conv, floor] of conventions) {
					expect(
						hueGap(token(c), token(conv)),
						`${c} hue vs ${conv}`,
					).toBeGreaterThanOrEqual(floor);
				}
			}
		}
		// Every two people apart, wash or edge.
		for (const [i, a] of people.entries()) {
			for (const b of people.slice(i + 1)) {
				expect(
					token(a) !== token(b) && token(`${a}-edge`) !== token(`${b}-edge`),
					`${a} vs ${b}`,
				).toBe(true);
			}
		}
	});

	it("the triage's scores and suggestions read (CAR-604)", () => {
		// The picked score in the control; the examples in the ? tooltip.
		for (const tone of ["ok", "warn", "bad"]) {
			for (const bg of ["pressed", "overlay"]) {
				expect(
					contrast(token(tone), token(bg)),
					`${tone} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
		// A suggestion's wash, agent/50 on an opened tile and on the summary.
		for (const under of ["raised", "surface"]) {
			const wash = over(token("agent"), 0.5, token(under));
			for (const text of ["ink", "ink-soft", "link", "bad", "agent-ink"]) {
				expect(
					contrast(token(text), wash),
					`${text} on agent/50 over ${under}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("the agent tint reads and stays clear of the review colours", () => {
		// Text on an agent message's wash, as on a person's.
		for (const text of ["ink", "ink-soft", "muted", "faint", "link"]) {
			expect(
				contrast(token(text), token("agent")),
				`${text} on agent`,
			).toBeGreaterThanOrEqual(4.5);
		}
		// The sparkle and the bubble's count, on the wash and off it.
		for (const bg of ["agent", "surface", "raised", "band", "overlay"]) {
			expect(
				contrast(token("agent-ink"), token(bg)),
				`agent-ink on ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
		// A tint, not a new surface.
		const step = contrast(token("agent"), token("raised"));
		expect(step, "agent vs raised").toBeGreaterThan(1.1);
		expect(step, "agent vs raised").toBeLessThan(1.5);
		// Never read as deleted/failing, added/passing, pending or done. The
		// add wash is the one exception (17°): the agent bubble does sit on
		// added rows, and is told apart from them by its agent-edge border,
		// its agent-ink sparkle and count, not by its wash.
		const conventions: [string, number][] = [
			["del", 40],
			["del-ink", 40],
			["bad", 40],
			["add-ink", 25],
			["ok", 25],
			["warn", 25],
			["done", 25],
			["violet", 25],
		];
		for (const c of ["agent", "agent-edge", "agent-ink"]) {
			for (const [conv, floor] of conventions) {
				expect(
					hueGap(token(c), token(conv)),
					`${c} hue vs ${conv}`,
				).toBeGreaterThanOrEqual(floor);
			}
		}
		// Its own colour, not anyone's (CAR-270): no person tint, grey or
		// hued, wash or edge, could pass for the agent's (agentClash).
		const agent = { wash: token("agent"), edge: token("agent-edge") };
		for (const p of Object.keys(TOKENS).filter((n) =>
			/^person-\d+(-edge)?$/.test(n),
		)) {
			expect(agentClash(token(p), agent), p).toBeNull();
		}
	});

	it("the agent-clash guard catches a near-teal, dark or grey-ish, and lets the people's kinds through", () => {
		const agent = { wash: token("agent"), edge: token("agent-edge") };
		// A dark near-teal: low chroma, yet 1 ΔE from the agent's wash.
		expect(agentClash("#1a3332", agent)).not.toBeNull();
		// The old person-2 (teal-blue, 30° of OKLCH hue away) and its edge.
		expect(agentClash("#18353f", agent)).not.toBeNull();
		expect(agentClash("#266b82", agent)).not.toBeNull();
		// The agent's own; a slate grey too near its wash (ΔE 3.5); a
		// greyish indigo, neither plainly grey nor plainly hued.
		expect(agentClash(agent.wash, agent)).not.toBeNull();
		expect(agentClash(agent.edge, agent)).not.toBeNull();
		expect(agentClash("#26303a", agent)).toMatch(/^ΔE/);
		expect(agentClash("#2c2a44", agent)).toMatch(/^chroma/);
		// A navy, a purple, a plain grey: fine.
		expect(agentClash("#1f2947", agent)).toBeNull();
		expect(agentClash("#6e3781", agent)).toBeNull();
		expect(agentClash("#302f2c", agent)).toBeNull();
	});

	it("people's tints look apart: neighbouring slots most of all (the first speakers are the commonest pair)", () => {
		const n = Object.keys(TOKENS).filter((k) => /^person-\d+$/.test(k)).length;
		for (const suffix of ["", "-edge"]) {
			const tints = Array.from({ length: n }, (_, i) =>
				token(`person-${i + 1}${suffix}`),
			);
			// Every two at least as far apart as the closest pair kept from
			// before CAR-270 (washes 2.0, edges 4.0)...
			const all = suffix ? 3.99 : 2;
			for (const [i, a] of tints.entries()) {
				for (const [j, b] of tints.entries()) {
					if (j <= i) continue;
					expect(
						deltaE(a, b),
						`person-${i + 1}${suffix} vs person-${j + 1}${suffix}`,
					).toBeGreaterThanOrEqual(all);
				}
			}
			// ...and slots in a row (the eighth speaker gets slot 1 again,
			// after slot 7) of other families, well apart.
			const next = suffix ? 9 : 4;
			for (const [i, a] of tints.entries()) {
				const j = (i + 1) % n;
				expect(
					deltaE(a, tints[j] as string),
					`person-${i + 1}${suffix} vs person-${j + 1}${suffix}`,
				).toBeGreaterThanOrEqual(next);
			}
		}
	});
	it("Home's rows, popovers and open box keep their text and icons readable", () => {
		// The open box's list and the row popovers: overlay, the highlighted
		// option pressed; marked title words (link), state icons, hints
		// (muted: faint only for the group headings, never on pressed).
		expect(contrast(token("faint"), token("overlay"))).toBeGreaterThanOrEqual(
			4.5,
		);
		for (const bg of ["overlay", "pressed"]) {
			for (const text of ["ink", "ink-soft", "muted", "link", "done", "bad"]) {
				expect(
					contrast(token(text), token(bg)),
					`${text} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
		// A hovered row (raised): its status icons and the turn's arrow.
		for (const tone of ["ok", "bad", "warn", "done", "accent", "faint"]) {
			expect(
				contrast(token(tone), token("raised")),
				`${tone} on raised`,
			).toBeGreaterThanOrEqual(4.5);
		}
		// The snooze date's OK button: canvas on accent.
		expect(contrast(token("canvas"), token("accent"))).toBeGreaterThanOrEqual(
			4.5,
		);
	});

	it("controls, fills and indicators stand out at 3:1", () => {
		const parts = [
			"line-strong",
			"accent",
			"ok-fill",
			"crossed",
			"crossed-light",
			"unreviewed",
			"crossed-strong",
		];
		for (const part of parts) {
			for (const bg of [...SURFACES, "code"]) {
				expect(
					contrast(token(part), token(bg)),
					`${part} on ${bg}`,
				).toBeGreaterThanOrEqual(3);
			}
		}
		// On a finished file's header (ok-wash): the outlines and fills that
		// show there. The pressed cross-off's crossed-strong fill is edged in
		// crossed; unreviewed never shows on a finished file.
		for (const part of [
			"line-strong",
			"accent",
			"ok-fill",
			"crossed",
			"crossed-light",
		]) {
			expect(
				contrast(token(part), token("ok-wash")),
				`${part} on ok-wash`,
			).toBeGreaterThanOrEqual(3);
		}
		// Meter fills against their track.
		for (const fill of ["ok-fill", "crossed", "crossed-light"]) {
			expect(
				contrast(token(fill), token("overlay")),
				`${fill} on the meter track`,
			).toBeGreaterThanOrEqual(3);
		}
	});

	it("file change-kind icons stand out at 3:1 wherever a file is listed", () => {
		// File headers (raised), the tree on the sidebar and sheet, a hovered
		// row (overlay) and the current row (accent/12).
		const behind = [...SURFACES, "overlay"].map((n) => token(n));
		for (const bg of ["canvas", "surface"]) {
			behind.push(over(token("accent"), 0.12, token(bg)));
		}
		for (const kind of ["ok", "bad", "warn", "muted"]) {
			for (const bg of behind) {
				expect(
					contrast(token(kind), bg),
					`${kind} on ${bg}`,
				).toBeGreaterThanOrEqual(3);
			}
		}
	});

	it("a finished header's text reads over its dried stain, seen through its band (CAR-389)", () => {
		// The dried stain (Splash.tsx): ok greens multiplied into the
		// ok-wash at full strength; over it the band every finished header
		// has (--splash-band-finished, no dried override).
		const m = css.match(/--splash-band-finished:\s*(\d+)%/);
		if (!m) throw new Error("no --splash-band-finished in index.css");
		const band = Number(m[1]) / 100;
		const wash = token("ok-wash");
		for (const paint of DRIED_COLORS) {
			const p = rgb(token(paint));
			const stain = `#${rgb(wash)
				.map((v, i) =>
					Math.round((v * (p[i] ?? 0)) / 255)
						.toString(16)
						.padStart(2, "0"),
				)
				.join("")}`;
			const behind = over(wash, band, stain);
			// What can lie over it (as CAR-388's check): text at 4.5:1, icons
			// and rings at 3:1 (unreviewed never shows on a finished header).
			for (const t of ["ink", "muted", "ok", "bad", "warn"])
				expect(
					contrast(token(t), behind),
					`${t} over the ${paint} stain`,
				).toBeGreaterThanOrEqual(4.5);
			for (const t of ["faint", "ok-fill", "crossed", "accent", "line-strong"])
				expect(
					contrast(token(t), behind),
					`${t} over the ${paint} stain`,
				).toBeGreaterThanOrEqual(3);
			// It still shows: a visible step from the bare wash (ΔE > 2),
			// and darker than it, unlike the wet paint's tint (the wash's
			// own lightness): a stain, not paint.
			expect(
				deltaE(behind, wash),
				`the ${paint} stain through the band`,
			).toBeGreaterThan(2);
			expect(luminance(behind)).toBeLessThan(luminance(wash));
		}
	});

	it("a finished file's header and tree row keep their text and icons readable", () => {
		// FileDiff: the opaque ok-wash header (it sticks over the diff), and
		// the tree's finished row: ok/8 over the sidebar and the sheet.
		const l = (hex: string) => luminance(hex);
		expect(
			l(token("ok-wash")),
			"the wash reads as a tint, not a new surface",
		).toBeGreaterThan(l(token("raised")));
		const behind: [string, string][] = [["ok-wash", token("ok-wash")]];
		for (const bg of ["canvas", "surface"]) {
			behind.push([
				`finished row over ${bg}`,
				over(token("ok"), 0.08, token(bg)),
			]);
		}
		for (const [name, bg] of behind) {
			// Path, names, progress, fade marker, counts and status text.
			for (const text of [
				"ink",
				"ink-soft",
				"muted",
				"faint",
				"ok",
				"bad",
				"warn",
				"done",
			]) {
				expect(
					contrast(token(text), bg),
					`${text} on ${name}`,
				).toBeGreaterThanOrEqual(4.5);
			}
			// Button outlines, the focus ring, the left edge.
			for (const part of ["ok-fill", "crossed", "accent"]) {
				expect(
					contrast(token(part), bg),
					`${part} on ${name}`,
				).toBeGreaterThanOrEqual(3);
			}
			// A crossed-off file's reason badge.
			expect(
				contrast(token("done"), over(token("crossed"), 0.2, bg)),
				`done badge on ${name}`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("a file header's and the review title's text keep their contrast over the paint splash, seen through the band (CAR-388)", () => {
		// The splash (Splash.tsx): on file headers a tint (mix-blend-color
		// at full strength: the paint's hue at the header's lightness), on
		// the title brand paint screened at 42%; over it the band, the
		// header's own colour at --splash-band. Worst case: text over the
		// paint of each hue at full strength (left of the mask's fade).
		const band = (name: string) => {
			const m = css.match(new RegExp(`--splash-band-${name}:\\s*(\\d+)%`));
			if (!m) throw new Error(`no --splash-band-${name} in index.css`);
			return Number(m[1]) / 100;
		};
		const screen = (paint: string, bg: string) => {
			const p = rgb(paint);
			const b = rgb(bg);
			return `#${p
				.map((v, i) =>
					Math.round(255 - ((255 - v) * (255 - (b[i] ?? 0))) / 255)
						.toString(16)
						.padStart(2, "0"),
				)
				.join("")}`;
		};
		// The `color` blend (W3C Compositing): SetLum(paint, Lum(backdrop)).
		const tint = (paint: string, bg: string) => {
			const lum = ([r, g, b]: number[]) =>
				0.3 * (r ?? 0) + 0.59 * (g ?? 0) + 0.11 * (b ?? 0);
			const p = rgb(paint).map((v) => v / 255);
			const target = lum(rgb(bg).map((v) => v / 255));
			let c = p.map((v) => v + target - lum(p));
			const l = lum(c);
			const lo = Math.min(...c);
			const hi = Math.max(...c);
			if (lo < 0) c = c.map((v) => l + ((v - l) * l) / (l - lo));
			if (hi > 1) c = c.map((v) => l + ((v - l) * (1 - l)) / (hi - l));
			return `#${c
				.map((v) =>
					Math.round(Math.min(1, Math.max(0, v)) * 255)
						.toString(16)
						.padStart(2, "0"),
				)
				.join("")}`;
		};
		const SPLASH_OPACITY = 0.42;
		const seen = (bg: string, strength: number) =>
			["magenta", "orange", "yellow", "teal", "violet"].map((hue) => {
				const painted = tint(token(hue), token(bg));
				return [hue, over(token(bg), strength, painted)] as const;
			});
		// What can lie over the splash (on a phone, all of the header):
		// toggle, status, change kind, path, LFS, counts, since chips, the
		// mark buttons and the meter. Text at 4.5:1, icons, rings and
		// outlines at 3:1.
		const text = ["ink", "muted", "ok", "bad", "warn"];
		const icons = [
			"faint",
			"ok-fill",
			"crossed",
			"accent",
			"unreviewed",
			"line-strong",
		];
		for (const [bg, state] of [
			["raised", "raised"],
			["ok-wash", "finished"],
		] as const) {
			const strength = band(state);
			for (const [hue, behind] of seen(bg, strength)) {
				for (const t of text)
					expect(
						contrast(token(t), behind),
						`${t} over ${hue} through the ${state} band`,
					).toBeGreaterThanOrEqual(4.5);
				for (const t of icons) {
					// Unreviewed never shows on a finished header.
					if (state === "finished" && t === "unreviewed") continue;
					expect(
						contrast(token(t), behind),
						`${t} over ${hue} through the ${state} band`,
					).toBeGreaterThanOrEqual(3);
				}
			}
			// The splash still shows through: the paint differs from the bare
			// header by a visible step (ΔE in OKLab, > 2 is noticeable).
			const visible = Math.max(
				...seen(bg, strength).map(([, behind]) => deltaE(behind, token(bg))),
			);
			expect(visible, `paint through the ${state} band`).toBeGreaterThan(2);
		}
		// The review title (App.tsx, TitleSplash): paint from both sides on
		// the page header's surface, a little violet from its glow at worst.
		const title = band("title");
		for (const bg of ["surface", "glow"] as const) {
			const under =
				bg === "glow"
					? over(token("violet"), 0.13, token("surface"))
					: token("surface");
			for (const hue of ["magenta", "orange", "yellow", "teal", "violet"]) {
				const painted = over(screen(token(hue), under), SPLASH_OPACITY, under);
				const behind = over(token("surface"), title, painted);
				// The title, its #number (muted, a link on hover).
				for (const t of ["ink", "muted", "link"])
					expect(
						contrast(token(t), behind),
						`${t} over ${hue} through the title band (${bg})`,
					).toBeGreaterThanOrEqual(4.5);
				expect(
					contrast(token("accent"), behind),
					`focus ring over ${hue} through the title band`,
				).toBeGreaterThanOrEqual(3);
				expect(
					deltaE(behind, under),
					`${hue} paint through the title band`,
				).toBeGreaterThan(2);
			}
		}
	});

	it("the focus ring shows at 3:1 on everything it can sit on", () => {
		const behind = [
			...SURFACES,
			"overlay",
			"pressed",
			"code",
			"hunk",
			"add",
			"del",
			"add-done",
			"del-done",
			"add-gutter",
			"del-gutter",
		].map((name) => [name, token(name)] as const);
		// The tree's current row: accent/12 over the sidebar and the sheet.
		for (const bg of ["canvas", "surface"]) {
			behind.push([
				`current row over ${bg}`,
				over(token("accent"), 0.12, token(bg)),
			]);
		}
		for (const [name, color] of behind) {
			expect(contrast(token("accent"), color), name).toBeGreaterThanOrEqual(3);
		}
	});

	it("a hunk's heading (muted) reads on its hunk and hidden-lines rows", () => {
		expect(contrast(token("muted"), token("hunk"))).toBeGreaterThanOrEqual(4.5);
		// A gap row's arrow lit where a click would press it.
		expect(contrast(token("ink"), token("pressed"))).toBeGreaterThanOrEqual(
			4.5,
		);
	});

	it("errors read on the hunk rows they can appear in", () => {
		expect(contrast(token("bad"), token("hunk"))).toBeGreaterThanOrEqual(4.5);
	});

	it("pressed and selected controls keep their label readable", () => {
		expect(
			contrast(token("ink"), token("crossed-strong")),
		).toBeGreaterThanOrEqual(4.5);
		expect(contrast(token("canvas"), token("accent"))).toBeGreaterThanOrEqual(
			4.5,
		);
		for (const end of ["cta-from", "cta-to"]) {
			expect(
				contrast(token("ink"), token(end)),
				`ink on ${end}`,
			).toBeGreaterThanOrEqual(4.5);
			// The progress chip inside "Review files": canvas/35 over the gradient.
			expect(
				contrast(token("ink"), over(token("canvas"), 0.35, token(end))),
				`ink on the chip over ${end}`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});
});

describe("diff colors", () => {
	// Reviewed clusters keep full text contrast on their quieter tints.
	const CODE_BGS = ["code", "add", "del", "add-done", "del-done"];

	it("code text and every syntax color read at 4.5:1 on context, added and deleted lines", () => {
		for (const [name, color] of Object.entries(SYNTAX)) {
			for (const bg of CODE_BGS) {
				expect(
					contrast(color, token(bg)),
					`${name} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
		for (const bg of CODE_BGS) {
			expect(contrast(token("code-ink"), token(bg))).toBeGreaterThanOrEqual(
				4.5,
			);
		}
	});

	it("line numbers and signs read at 4.5:1 in their gutters", () => {
		const pairs = [
			["faint", "code"],
			["add-ink", "add-gutter"],
			["add-ink", "add"],
			["del-ink", "del-gutter"],
			["del-ink", "del"],
			["add-ink", "add-done"],
			["del-ink", "del-done"],
			["hunk-ink", "hunk"],
		];
		for (const [fg = "", bg = ""] of pairs) {
			expect(
				contrast(token(fg), token(bg)),
				`${fg} on ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("hidden-character marks are quieter than code and apart from comments, yet show on every line", () => {
		// The owner (2026-11-22): "the hidden characters have the same design
		// as comments. I'd like them to be more subtle, and distinct from code
		// comments"; then (2026-11-23) "Make the color a little more muted and
		// subtle", and after that round "Make the whitespace marks even dimmer".
		// Whitespace marks (spaces, tabs, line endings;
		// src/web/code/Invisibles.tsx) take `invisible`; an escape's label
		// takes `invisible-strong`, a notch up, on an invisible/10 chip.
		const mark = token("invisible");
		const strong = token("invisible-strong");
		/** Every background a mark can sit on, under no wash, a thread's and a pick's. */
		const PLAIN = [...CODE_BGS, "span", "find"];
		const WORD = ["add-word", "del-word", "add-word-done", "del-word-done"];
		const backs = (names: string[]) =>
			names.flatMap((bg) =>
				WASHES.map((wash) => ({
					name: `${bg} under accent/${wash * 100}`,
					wash,
					color: washed(token(bg), wash),
				})),
			);
		// Floors: still visible. A whitespace mark 2:1 on every row, span and
		// find, under every wash; inside a word tint (which itself says
		// "changed") 1.4:1, 1.2:1 under a wash.
		for (const back of backs(PLAIN))
			expect(
				contrast(mark, back.color),
				`invisible on ${back.name}`,
			).toBeGreaterThanOrEqual(2);
		for (const back of backs(WORD))
			expect(
				contrast(mark, back.color),
				`invisible on ${back.name}`,
			).toBeGreaterThanOrEqual(back.wash ? 1.2 : 1.4);
		// An escape (a character that prints as nothing: principle 2) stays
		// legible: its label on its chip 3:1 on every row, span and find under
		// every wash, 2:1 inside a word tint; and above the whitespace marks.
		for (const back of backs([...PLAIN, ...WORD])) {
			const chip = over(mark, 0.1, back.color);
			expect(
				contrast(strong, chip),
				`escape on its chip over ${back.name}`,
			).toBeGreaterThanOrEqual(
				PLAIN.some((b) => back.name.startsWith(`${b} `)) ? 3 : 2,
			);
			expect(contrast(strong, chip)).toBeGreaterThan(
				contrast(mark, back.color),
			);
		}
		// Ceilings: subtle. On each code row a whitespace mark has at most 55%
		// (about half) of the comment color's contrast, an escape's label at
		// most 85%; both under `faint` and code-ink.
		for (const bg of CODE_BGS) {
			const comment = contrast(SYNTAX.comment, token(bg));
			expect(
				contrast(mark, token(bg)),
				`invisible on ${bg}`,
			).toBeLessThanOrEqual(0.55 * comment);
			const chip = over(mark, 0.1, token(bg));
			expect(contrast(strong, chip), `escape on ${bg}`).toBeLessThanOrEqual(
				0.85 * comment,
			);
			for (const louder of [token("faint"), token("code-ink")])
				expect(
					contrast(strong, chip),
					`escape quieter than ${louder} on ${bg}`,
				).toBeLessThan(contrast(louder, token(bg)));
		}
		// Not the comment's (or faint's) blue-grey: near-neutral stones of
		// another hue, so a mark never reads as commented code.
		for (const own of [mark, strong])
			for (const other of [SYNTAX.comment, token("faint")]) {
				expect(chroma(own)).toBeLessThan(chroma(other) / 3);
				expect(
					hueGap(own, other),
					`${own} apart from ${other}`,
				).toBeGreaterThan(90);
			}
		// Comments are italic in the syntax theme; marks stay upright (not-italic).
		const comment = syntaxTheme.settings?.find((s) =>
			[s.scope ?? []].flat().includes("comment"),
		);
		expect(comment?.settings.fontStyle).toBe("italic");
	});

	it("bidi controls read at 4.5:1 on their warn tint on every code line", () => {
		for (const bg of CODE_BGS) {
			const tint = over(token("warn"), 0.15, token(bg));
			expect(
				contrast(token("warn"), tint),
				`warn on warn/15 over ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
	});

	it("the commented-line tint (mark-tint, accent/8) keeps every code color readable", () => {
		// Over context, added and deleted lines, and their gutters' numbers.
		const tinted = (bg: string) => over(token("accent"), 0.08, token(bg));
		for (const [fg, bg] of [
			["add-ink", "add-gutter"],
			["del-ink", "del-gutter"],
		] as const) {
			expect(
				contrast(token(fg), tinted(bg)),
				`${fg} on tinted ${bg}`,
			).toBeGreaterThanOrEqual(4.5);
		}
		for (const bg of CODE_BGS) {
			const back = tinted(bg);
			for (const fg of ["code-ink", "faint", "add-ink", "del-ink"]) {
				expect(
					contrast(token(fg), back),
					`${fg} on tinted ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
			for (const [name, color] of Object.entries(SYNTAX)) {
				expect(
					contrast(color, back),
					`${name} on tinted ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
			// The focus ring still shows on it.
			expect(contrast(token("accent"), back)).toBeGreaterThanOrEqual(3);
		}
		// Added and deleted rows stay apart: tinted, the add row is still the
		// greenest and the delete row the reddest.
		const [ar = 0, ag = 0] = rgb(tinted("add"));
		const [dr = 0, dg = 0] = rgb(tinted("del"));
		expect(ag).toBeGreaterThan(ar);
		expect(dr).toBeGreaterThan(dg);
		expect(hueGap(tinted("add"), tinted("del"))).toBeGreaterThan(90);
	});

	/** Every color code is drawn in: the code, markers and signs, then each syntax color. */
	const CODE_COLORS = [
		["code-ink", token("code-ink")],
		["faint", token("faint")],
		["add-ink", token("add-ink")],
		["del-ink", token("del-ink")],
		...Object.entries(SYNTAX),
	] as const;
	/** No wash, a thread's or a landing's (mark-tint, accent/8), a pick's (line-picked, accent/10). */
	const WASHES = [0, 0.08, 0.1] as const;
	const washed = (bg: string, wash: number) =>
		wash ? over(token("accent"), wash, bg) : bg;

	it("word marks are the owner's brighter tints, never less readable than when chosen, and stay add/del", () => {
		// The owner chose GitHub-like bright marks over 4.5:1 for every color
		// (2026-11-02, after comparing four options): "(d) seems much less
		// visible than (c). Let's go with (c) please". Some code colors fall
		// below 4.5:1 on them (the faint dots and comments most). Each color's
		// contrast on each mark, under each wash, is pinned at what it was
		// then (rounded down): a change may raise it, never lower it.
		// Order: CODE_COLORS.
		const FLOORS: Record<string, Record<(typeof WASHES)[number], number[]>> = {
			"add-word": {
				0: [
					6.4, 2.81, 5.34, 3.87, 6.4, 2.85, 3.87, 5.75, 4.13, 4.65, 4.01, 5.47,
					4.03, 4.58,
				],
				0.08: [
					5.77, 2.53, 4.81, 3.49, 5.77, 2.57, 3.49, 5.18, 3.73, 4.19, 3.62,
					4.93, 3.64, 4.13,
				],
				0.1: [
					5.59, 2.45, 4.66, 3.38, 5.59, 2.49, 3.38, 5.02, 3.61, 4.06, 3.51,
					4.78, 3.52, 4,
				],
			},
			"del-word": {
				0: [
					9.32, 4.09, 7.78, 5.64, 9.32, 4.16, 5.63, 8.37, 6.02, 6.77, 5.85,
					7.97, 5.88, 6.67,
				],
				0.08: [
					8.3, 3.64, 6.92, 5.02, 8.3, 3.7, 5.01, 7.45, 5.36, 6.03, 5.21, 7.1,
					5.23, 5.94,
				],
				0.1: [
					8.01, 3.51, 6.68, 4.85, 8.01, 3.57, 4.84, 7.2, 5.18, 5.82, 5.03, 6.85,
					5.05, 5.73,
				],
			},
			"add-word-done": {
				0: [
					7.94, 3.48, 6.62, 4.8, 7.94, 3.54, 4.8, 7.13, 5.13, 5.77, 4.98, 6.79,
					5.01, 5.68,
				],
				0.08: [
					7.04, 3.09, 5.88, 4.26, 7.04, 3.14, 4.26, 6.33, 4.55, 5.12, 4.42,
					6.02, 4.44, 5.04,
				],
				0.1: [
					6.8, 2.98, 5.67, 4.11, 6.8, 3.03, 4.11, 6.11, 4.39, 4.94, 4.27, 5.81,
					4.29, 4.86,
				],
			},
			"del-word-done": {
				0: [
					10.01, 4.39, 8.35, 6.06, 10.01, 4.46, 6.05, 8.99, 6.47, 7.28, 6.28,
					8.56, 6.32, 7.17,
				],
				0.08: [
					8.74, 3.84, 7.29, 5.29, 8.74, 3.9, 5.28, 7.85, 5.65, 6.35, 5.49, 7.48,
					5.52, 6.26,
				],
				0.1: [
					8.42, 3.69, 7.02, 5.09, 8.42, 3.75, 5.09, 7.56, 5.44, 6.12, 5.28, 7.2,
					5.31, 6.02,
				],
			},
		};
		// A pair's changed tokens (CodeLine `words`): a stronger tint of the
		// line's own color, on live and reviewed rows; a thread's, a
		// landing's or a pick's wash shows over them (--wash).
		const WORDS = [
			["add-word", "add", "del"],
			["del-word", "del", "add"],
			["add-word-done", "add-done", "del-done"],
			["del-word-done", "del-done", "add-done"],
		] as const;
		const dist = (a: string, b: string) =>
			Math.hypot(...rgb(a).map((v, i) => v - (rgb(b)[i] ?? 0)));
		for (const [word, own, other] of WORDS) {
			for (const wash of WASHES) {
				const back = washed(token(word), wash);
				CODE_COLORS.forEach(([name, color], i) => {
					expect(
						contrast(color, back),
						`${name} on ${word} under accent/${wash * 100}`,
					).toBeGreaterThanOrEqual(FLOORS[word]?.[wash]?.[i] ?? 4.5);
				});
			}
			// Its own kind's hue, and it stands out from its row.
			expect(
				dist(token(word), token(own)),
				`${word} nearer ${own} than ${other}`,
			).toBeLessThan(dist(token(word), token(other)));
			expect(
				dist(token(word), token(own)),
				`${word} on ${own}`,
			).toBeGreaterThan(12);
			expect(
				chroma(token(word)),
				`${word} stronger than ${own}`,
			).toBeGreaterThan(chroma(token(own)));
		}
	});

	it("rows keep every code color at 4.5:1 under no wash, a thread's and a pick's", () => {
		// Known gap, from before word marks: a pick's wash (accent/10) on an
		// added row leaves the faint dots and comments just under 4.5:1.
		// Pinned so it can't get worse.
		const GAPS: Record<string, number> = {
			"add 0.1 faint": 4.41,
			"add 0.1 comment": 4.48,
		};
		for (const bg of CODE_BGS) {
			for (const wash of WASHES) {
				const back = washed(token(bg), wash);
				for (const [name, color] of CODE_COLORS) {
					expect(
						contrast(color, back),
						`${name} on ${bg} under accent/${wash * 100}`,
					).toBeGreaterThanOrEqual(GAPS[`${bg} ${wash} ${name}`] ?? 4.5);
				}
			}
		}
	});

	it("a thread's or a pick's wash shows over word marks", () => {
		// The washes are inset shadows on the cells, painted under the cell's
		// content: a word mark's background would hide them. Each wash names
		// its color --wash (on the cells it washes) and paints with it, and a
		// word mark layers --wash over its own tint.
		const utility = (name: string) => {
			const at = css.indexOf(`@utility ${name} {`);
			expect(at, `@utility ${name}`).toBeGreaterThanOrEqual(0);
			let depth = 0;
			for (let i = css.indexOf("{", at); i < css.length; i++) {
				if (css[i] === "{") depth++;
				else if (css[i] === "}" && --depth === 0) return css.slice(at, i + 1);
			}
			throw new Error(`unclosed @utility ${name}`);
		};
		for (const name of [
			"mark-tint",
			"mark-tint-cell",
			"thread-mark",
			"thread-mark-cell",
			"line-picked",
			"line-picked-cell",
		]) {
			const body = utility(name);
			// Every 100vmax wash shadow is var(--wash), and --wash is set.
			expect(body, name).toMatch(/--wash:\s*color-mix\(/);
			const washes = [...body.matchAll(/inset 0 0 0 100vmax\s+([^;,]+)/g)];
			expect(washes.length, name).toBeGreaterThan(0);
			for (const [, color] of washes)
				expect(color?.trim(), name).toBe("var(--wash)");
		}
		expect(css).toMatch(/@property --wash \{[^}]*inherits: true/);
		expect(css).toMatch(
			/\[data-word\] \{[^}]*background-image: linear-gradient\(\s*var\(--wash\),\s*var\(--wash\)\s*\)/,
		);
	});

	it("keeps added green and deleted red apart from each other", () => {
		// Green: between yellow-green and teal; red: between magenta and red.
		for (const green of ["ok", "ok-fill", "add-ink"]) {
			expect(hue(token(green))).toBeGreaterThan(120);
			expect(hue(token(green))).toBeLessThan(165);
		}
		for (const red of ["bad", "del-ink"]) {
			expect(hue(token(red))).toBeGreaterThan(330);
		}
	});

	it("keeps every syntax hue at least 25° from the added and deleted inks", () => {
		for (const [name, color] of Object.entries(SYNTAX)) {
			for (const ink of ["add-ink", "del-ink"]) {
				expect(
					hueGap(color, token(ink)),
					`${name} vs ${ink}`,
				).toBeGreaterThanOrEqual(25);
			}
		}
	});
});

describe("literal colors that mirror tokens", () => {
	it("the theme-color meta is the header surface", () => {
		const html = readFileSync(
			resolve(import.meta.dirname, "index.html"),
			"utf8",
		);
		const meta = html.match(/name="theme-color" content="(#[0-9a-f]{6})"/i);
		expect(meta?.[1]?.toLowerCase()).toBe(token("surface"));
	});

	it("the image view's labels, tags and dimensions read at 4.5:1", () => {
		// "added"/"deleted" labels: the row tint behind the row ink.
		expect(contrast(token("add-ink"), token("add"))).toBeGreaterThanOrEqual(
			4.5,
		);
		expect(contrast(token("del-ink"), token("del"))).toBeGreaterThanOrEqual(
			4.5,
		);
		// The stage's "before"/"after" tags: canvas at 85% over whatever the
		// image is there, from white to black, and the checkerboard.
		for (const under of [
			"#ffffff",
			"#000000",
			token("checker-a"),
			token("checker-b"),
		]) {
			const back = over(token("canvas"), 0.85, under);
			for (const fg of ["add-ink", "del-ink"]) {
				expect(
					contrast(token(fg), back),
					`${fg} tag over ${under}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
		// The toolbar's dimensions (band) and the captions and fade keys (surface).
		for (const bg of ["band", "surface"]) {
			for (const fg of ["add-ink", "del-ink", "faint"]) {
				expect(
					contrast(token(fg), token(bg)),
					`${fg} on ${bg}`,
				).toBeGreaterThanOrEqual(4.5);
			}
		}
	});

	it("the checkerboard's two greys differ, and stay darker than the surfaces' text", () => {
		expect(token("checker-a")).not.toBe(token("checker-b"));
		for (const c of ["checker-a", "checker-b"]) {
			expect(luminance(token(c))).toBeLessThan(luminance(token("faint")));
		}
	});

	it("the syntax theme's background is the code background", () => {
		expect(syntaxTheme.colors?.["editor.background"]).toBe(token("code"));
	});
});

describe("sticky stack", () => {
	it("drops the page's scroll padding while the find box has focus (typing would scroll to the top), and for no other box", () => {
		const rule = css.match(/html:has\(([^)]*)\)\s*\{([^}]*)\}/);
		expect(rule?.[1]?.trim()).toBe("[data-find-box]:focus");
		expect(rule?.[2]).toMatch(/scroll-padding-top:\s*0;/);
	});
});

describe("canvas pattern (CAR-400)", () => {
	const body = css.match(/\tbody \{([\s\S]*?)\n\t\}/)?.[1] ?? "";
	const tile = body.match(/url\("data:image\/svg\+xml,([^"]*)"\)/)?.[1] ?? "";
	const opacity = Number(tile.match(/opacity='([\d.]+)'/)?.[1]);

	it("draws only in token colours: ink-soft skulls, canvas eyes, brand dots", () => {
		const used = new Set(
			[...tile.matchAll(/%23([0-9a-f]{6})/gi)].map((m) => `#${m[1]}`),
		);
		// By value: yellow and warn share one (the dot is the brand's).
		const allowed = [
			"canvas",
			"ink-soft",
			"magenta",
			"teal",
			"violet",
			"yellow",
		];
		expect([...used].sort()).toEqual(
			[...new Set(allowed.map((t) => token(t).toLowerCase()))].sort(),
		);
	});

	it("stays a texture: at most 14%, and the faintest text keeps 4.5:1 over its brightest mark", () => {
		expect(opacity).toBeGreaterThan(0);
		expect(opacity).toBeLessThanOrEqual(0.14);
		const brightest = over(token("ink-soft"), opacity, token("canvas"));
		expect(contrast(token("faint"), brightest)).toBeGreaterThanOrEqual(4.5);
		// Phones: the canvas dims it by a third again.
		expect(body).toMatch(
			/@media \(width < 40rem\)\s*\{\s*--canvas-dim: color-mix\(in srgb, var\(--color-canvas\) 35%, transparent\);/,
		);
	});

	it("canvas-tint is the tone at 10% over canvas: the colour the notices' contrast test checks", () => {
		const rule =
			css.match(/@utility canvas-tint-\* \{([\s\S]*?)\n\}/)?.[1] ?? "";
		const flat = rule.replace(/\s+/g, " ");
		expect(flat).toContain(
			"color-mix( in srgb, --value(--color-*) 10%, var(--color-canvas) )",
		);
		// The modifier's strength (canvas-tint-accent/15) over canvas too.
		expect(flat).toContain(
			"color-mix( in srgb, --value(--color-*) calc(--modifier(integer) * 1%), var(--color-canvas) )",
		);
	});

	it("scrolls with the page (no fixed attachment, which repaints on scroll)", () => {
		expect(body).not.toMatch(/background-attachment/);
		expect(body).toMatch(/background-size:\s*100% 100%,\s*40px 40px;/);
	});
});
