// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OneLine } from "./OneLine";

afterEach(cleanup);

/** The text as drawn, its code in <>. */
const drawn = (text: string) => {
	const { container } = render(<OneLine text={text} />);
	return [...container.childNodes]
		.map((n) => (n.nodeName === "CODE" ? `<${n.textContent}>` : n.textContent))
		.join("");
};

describe("OneLine", () => {
	it.each([
		["plain", "No tests at all", "No tests at all"],
		["code", "Fired with `void`; `a` too", "Fired with <void>; <a> too"],
		["alone", "`void`", "<void>"],
		[
			"an unpaired one, as a text cut short leaves",
			"Fired `a` and `vo",
			"Fired <a> and `vo",
		],
		["an empty pair", "a `` b", "a `` b"],
		["double backticks around one", "use ``a`b`` here", "use <a`b> here"],
		[
			"no other Markdown",
			"**b** _i_ [x](javascript:1) # h",
			"**b** _i_ [x](javascript:1) # h",
		],
		[
			"no HTML, in or out of code",
			"<b>x</b> `<i>y</i>`",
			"<b>x</b> <<i>y</i>>",
		],
	])("%s", (_, text, result) => {
		expect(drawn(text)).toBe(result);
	});

	it("makes no element but code", () => {
		const { container } = render(
			<OneLine text="<img src=x onerror=1> `<script>1</script>`" />,
		);
		expect([...container.querySelectorAll("*")].map((e) => e.tagName)).toEqual([
			"CODE",
		]);
	});
});
