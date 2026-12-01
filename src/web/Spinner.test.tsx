// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
	SkeletonBar,
	SPINNER_DROPS_MIN,
	Spinner,
	SpinnerIcon,
} from "./Spinner";

afterEach(cleanup);

/** Every size a spinner is drawn at in the app (default 16, AgentChip 18). */
const SIZES = [10, 12, 14, 16, 18, 20, 24];

describe("SpinnerIcon", () => {
	it.each(SIZES)(
		"draws the gradient ring at %ipx, spinning, hidden",
		(size) => {
			const { container } = render(<SpinnerIcon size={size} />);
			const svg = container.querySelector("svg");
			expect(svg).not.toBeNull();
			expect(svg?.getAttribute("width")).toBe(String(size));
			expect(svg?.getAttribute("height")).toBe(String(size));
			expect(svg?.getAttribute("aria-hidden")).toBe("true");
			expect(svg).toHaveClass("animate-spin", "motion-reduce:animate-none");
			// The ring's stroke points at this spinner's own gradient.
			const gradient = svg?.querySelector("linearGradient");
			expect(gradient?.id).toBeTruthy();
			expect(
				svg?.querySelector(`circle[stroke="url(#${gradient?.id})"]`),
			).not.toBeNull();
			// Paint drops only where they are more than a pixel.
			expect(svg?.querySelectorAll("[data-spinner-drops] circle")).toHaveLength(
				size >= SPINNER_DROPS_MIN ? 3 : 0,
			);
		},
	);

	it("is 16px by default", () => {
		const { container } = render(<SpinnerIcon />);
		expect(container.querySelector("svg")?.getAttribute("width")).toBe("16");
	});

	it("gives each spinner its own gradient id", () => {
		const { container } = render(
			<>
				<SpinnerIcon />
				<SpinnerIcon />
			</>,
		);
		const ids = [...container.querySelectorAll("linearGradient")].map(
			(g) => g.id,
		);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
		// Usable in url(#…) as is.
		for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
	});
});

describe("Spinner", () => {
	it("keeps its name and status role around the ring", () => {
		render(
			<Spinner label="Opening the PR" size={12}>
				Opening…
			</Spinner>,
		);
		const status = screen.getByRole("status", { name: "Opening the PR" });
		expect(status).toHaveTextContent("Opening…");
		expect(status.querySelector("svg")?.getAttribute("width")).toBe("12");
	});
});

describe("SkeletonBar", () => {
	it("is a hidden bar with the brand sweep, sized by its class", () => {
		const { container } = render(<SkeletonBar className="w-24" />);
		const bar = container.firstElementChild;
		expect(bar?.getAttribute("aria-hidden")).toBe("true");
		expect(bar).toHaveClass("skeleton-sweep", "h-3", "w-24", "bg-overlay");
	});
});
