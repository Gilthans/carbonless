import { describe, expect, it } from "vitest";
import { prPeople } from "./attentionApi";

const p = (login: string, avatarUrl = `https://a/${login}`) => ({
	login,
	avatarUrl,
});

describe("prPeople (CAR-529)", () => {
	it("joins Home's row, the attention set's people and the viewer", () => {
		const out = prPeople(
			{ Ann: p("Ann") },
			{ people: { bob: p("bob") } },
			p("me"),
		);
		expect(out.Ann?.avatarUrl).toBe("https://a/Ann");
		expect(out.bob?.avatarUrl).toBe("https://a/bob");
		expect(out.me?.avatarUrl).toBe("https://a/me");
	});

	it("the viewer's from the session only where none is known, any case", () => {
		const known = prPeople(
			{ Me: p("Me", "https://a/row") },
			undefined,
			p("me"),
		);
		expect(Object.keys(known)).toEqual(["Me"]);
		const blank = prPeople({ Me: p("Me", "") }, undefined, p("me"));
		expect(blank).toEqual({ Me: p("Me", "https://a/me") });
	});

	it("nothing for a viewer with no login or avatar yet", () => {
		expect(prPeople(undefined, undefined, p("", "https://a/x"))).toEqual({});
		expect(prPeople(undefined, undefined, p("me", ""))).toEqual({});
	});
});
