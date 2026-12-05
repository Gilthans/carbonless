// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentChipHalo, AgentFace } from "./AgentFace";

afterEach(cleanup);

describe("AgentFace (CAR-407)", () => {
	it("the agent's sparkle has a petal in each corner, hidden and inert", () => {
		render(<AgentFace size={14} speaker className="text-agent-ink" />);
		const box = screen.getByTestId("haloed");
		expect(box.style.width).toBe("14px");
		// The sparkle first (what a speaker test reads), the petals over it.
		expect(box.firstElementChild?.getAttribute("data-speaker")).toBe("ai");
		const frame = screen.getByTestId("avatar-halo");
		expect(frame.getAttribute("aria-hidden")).toBe("true");
		expect(frame.getAttribute("class")).toContain("pointer-events-none");
		expect(frame.querySelectorAll("[data-mark=petal]")).toHaveLength(12);
	});

	it("the chip's face: a petal in each corner of its 32px square", () => {
		render(<AgentChipHalo size={32} />);
		const frame = screen.getByTestId("avatar-halo");
		expect(frame.getAttribute("width")).toBe("32");
		expect(frame.querySelectorAll("[data-mark=petal]")).toHaveLength(12);
	});
});
