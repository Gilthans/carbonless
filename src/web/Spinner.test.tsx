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

const parts = (container: HTMLElement) => {
	const box = container.querySelector<HTMLElement>("[data-spinner]");
	return {
		box,
		ring: box?.querySelector("svg[data-spinner-ring]"),
		handle: box?.querySelector("svg[data-spinner-handle]"),
	};
};

describe("SpinnerIcon", () => {
	it.each(SIZES)(
		"draws the magnifier at %ipx: a spinning ring over a still handle, hidden",
		(size) => {
			const { container } = render(<SpinnerIcon size={size} />);
			const { box, ring, handle } = parts(container);
			expect(box?.getAttribute("aria-hidden")).toBe("true");
			expect(box?.style.width).toBe(`${size}px`);
			expect(box?.style.height).toBe(`${size}px`);
			// The first svg spins (what callers' tests look for); the handle
			// doesn't.
			expect(container.querySelector("svg")).toBe(ring);
			expect(ring).toHaveClass("animate-spin", "motion-reduce:animate-none");
			expect(handle).not.toHaveClass("animate-spin");
			expect(handle?.getAttribute("width")).toBe(String(size));
			// Each points at this spinner's own gradient.
			const [ringGradient, handleGradient] = [ring, handle].map(
				(svg) => svg?.querySelector("linearGradient")?.id,
			);
			expect(ringGradient).toBeTruthy();
			expect(handleGradient).toBeTruthy();
			expect(
				ring?.querySelector(`circle[stroke="url(#${ringGradient})"]`),
			).not.toBeNull();
			expect(
				handle?.querySelector(`line[stroke="url(#${handleGradient})"]`),
			).not.toBeNull();
			// Paint drops only where they are more than a pixel.
			expect(
				ring?.querySelectorAll("[data-spinner-drops] circle"),
			).toHaveLength(size >= SPINNER_DROPS_MIN ? 3 : 0);
		},
	);

	it("is 16px by default", () => {
		const { container } = render(<SpinnerIcon />);
		expect(parts(container).box?.style.width).toBe("16px");
	});

	it("gives each spinner its own gradient ids", () => {
		const { container } = render(
			<>
				<SpinnerIcon />
				<SpinnerIcon />
			</>,
		);
		const ids = [...container.querySelectorAll("linearGradient")].map(
			(g) => g.id,
		);
		expect(ids).toHaveLength(4);
		expect(new Set(ids).size).toBe(4);
		// Usable in url(#…) as is.
		for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
	});
});

describe("Spinner", () => {
	it("keeps its name and status role around the magnifier", () => {
		render(
			<Spinner label="Opening the PR" size={12}>
				Opening…
			</Spinner>,
		);
		const status = screen.getByRole("status", { name: "Opening the PR" });
		expect(status).toHaveTextContent("Opening…");
		expect(
			status.querySelector<HTMLElement>("[data-spinner]")?.style.width,
		).toBe("12px");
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
