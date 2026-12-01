// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SkullIcon, type SkullKind } from "./SkullIcon";

describe("SkullIcon", () => {
	it.each<SkullKind>(["smile", "talk", "stern", "agent"])(
		"%s is decorative, sized, and drawn in the text colour",
		(kind) => {
			const { container } = render(<SkullIcon kind={kind} size={20} />);
			const svg = container.querySelector("svg");
			expect(svg).toHaveAttribute("aria-hidden", "true");
			expect(svg).toHaveAttribute("data-skull", kind);
			expect(svg).toHaveAttribute("width", "20");
			// No raw colour: currentColor, or a token class for the agent's pupils.
			for (const el of container.querySelectorAll("[fill],[stroke]")) {
				for (const attr of ["fill", "stroke"]) {
					const v = el.getAttribute(attr);
					if (v) expect(v).toMatch(/^(currentColor|none)$/);
				}
			}
		},
	);

	it("each kind has its own face", () => {
		const faces = (["smile", "talk", "stern", "agent"] as const).map(
			(kind) => render(<SkullIcon kind={kind} />).container.innerHTML,
		);
		expect(
			new Set(faces.map((f) => f.replace(/data-skull="\w+"/, ""))).size,
		).toBe(4);
	});
});
