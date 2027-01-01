// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOAST_CLEAR, ToastSlot, ToastStack } from "./Toasts";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const clear = () =>
	document.documentElement.style.getPropertyValue(TOAST_CLEAR);

function Page() {
	const [shown, setShown] = useState(false);
	return (
		<ToastStack>
			<button type="button" onClick={() => setShown((s) => !s)}>
				toggle
			</button>
			{shown && (
				<ToastSlot>
					<div data-testid="toast">An update</div>
				</ToastSlot>
			)}
		</ToastStack>
	);
}

describe("ToastStack", () => {
	it("publishes how far up the toasts reach while one shows, 0 without", async () => {
		// The stack's top 200px above the window's bottom.
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
			function (this: HTMLElement) {
				return {
					top: window.innerHeight - 200,
				} as DOMRect;
			},
		);
		render(<Page />);
		expect(clear()).toBe("0px");
		await act(async () => screen.getByRole("button").click());
		await screen.findByTestId("toast");
		await vi.waitFor(() => expect(clear()).toBe("200px"));
		await act(async () => screen.getByRole("button").click());
		await vi.waitFor(() => expect(clear()).toBe("0px"));
	});

	it("sits over what a page keeps clear when it would cover it, and nowhere else", async () => {
		// The window is 768px: the toast is 704 to 752 from its top, 16 to 400
		// from its left; `kept` is what mustn't be covered.
		let kept = { top: 700, bottom: 764, left: 100, right: 900 };
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
			function (this: HTMLElement) {
				const box = this.hasAttribute("data-toasts-clear")
					? kept
					: { top: 704, bottom: 752, left: 16, right: 400 };
				return { ...box, height: box.bottom - box.top } as DOMRect;
			},
		);
		render(
			<>
				<div data-toasts-clear="" />
				<Page />
			</>,
		);
		const lift = () =>
			screen.getByTestId("toast-stack").style.getPropertyValue("--toast-lift");
		await act(async () => screen.getByRole("button").click());
		await vi.waitFor(() => expect(lift()).toBe("76px"));
		const scrolledTo = async (box: typeof kept, says: string) => {
			kept = box;
			act(() => {
				window.dispatchEvent(new Event("scroll"));
			});
			await vi.waitFor(() => expect(lift()).toBe(says));
		};
		// Scrolled clear of it.
		await scrolledTo({ ...kept, top: 500, bottom: 564 }, "");
		await scrolledTo({ ...kept, top: 690, bottom: 764 }, "86px");
		// Beside it; on a page that is hidden; too tall to sit over.
		await scrolledTo({ ...kept, left: 420 }, "");
		await scrolledTo({ top: 690, bottom: 764, left: 0, right: 900 }, "86px");
		await scrolledTo({ top: 0, bottom: 0, left: 0, right: 0 }, "");
		await scrolledTo({ top: 690, bottom: 764, left: 0, right: 900 }, "86px");
		await scrolledTo({ top: 20, bottom: 764, left: 0, right: 900 }, "");
	});

	it("removes it with the stack", () => {
		render(<Page />);
		expect(clear()).toBe("0px");
		cleanup();
		expect(clear()).toBe("");
	});
});
