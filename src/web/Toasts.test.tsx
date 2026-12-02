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

	it("removes it with the stack", () => {
		render(<Page />);
		expect(clear()).toBe("0px");
		cleanup();
		expect(clear()).toBe("");
	});
});
