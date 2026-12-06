// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorMessage } from "./ui";

afterEach(cleanup);

describe("ErrorMessage", () => {
	it("in a card, popover or header: bad at 10% over its parent, as before", () => {
		render(
			<div className="bg-overlay">
				<ErrorMessage error={new Error("nope")} />
			</div>,
		);
		const alert = screen.getByRole("alert");
		expect(alert).toHaveClass("bg-bad/10");
		expect(alert).not.toHaveClass("canvas-tint-bad");
	});

	it("on the page canvas: the same colour, opaque, so the pattern stays out (CAR-400)", () => {
		render(<ErrorMessage error={new Error("nope")} onCanvas />);
		const alert = screen.getByRole("alert");
		expect(alert).toHaveClass("canvas-tint-bad");
		expect(alert).not.toHaveClass("bg-bad/10");
	});
});
