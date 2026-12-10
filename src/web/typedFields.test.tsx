// @vitest-environment jsdom

import { act, cleanup, render } from "@testing-library/react";
import { useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, it } from "vitest";
import { resetTypedFields, useTypedFields } from "./typedFields";

afterEach(() => {
	cleanup();
	resetTypedFields();
});

/** A box's text kept outside React, as the verdict's message is (verdictDraft.ts). */
function textStore() {
	let text = "";
	const listeners = new Set<() => void>();
	return {
		get: () => text,
		set: (next: string) => {
			text = next;
			for (const l of listeners) l();
		},
		subscribe: (l: () => void) => {
			listeners.add(l);
			return () => {
				listeners.delete(l);
			};
		},
	};
}

it("a character typed while a render is pending reaches the box's onChange: the net never renders ahead of it (CAR-500)", () => {
	const store = textStore();
	let bump: (n: number) => void = () => {};
	function Box() {
		const text = useSyncExternalStore(store.subscribe, store.get);
		const [n, setN] = useState(0);
		bump = setN;
		return (
			<textarea
				aria-label="Message"
				data-n={n}
				value={text}
				onChange={(e) => store.set(e.target.value)}
			/>
		);
	}
	// What tells crb the page is busy (UpdateToast's BusyReporter).
	function Busy() {
		return <span data-testid="busy">{String(useTypedFields())}</span>;
	}
	const view = render(
		<>
			<Box />
			<Busy />
		</>,
	);
	const box = view.getByRole("textbox") as HTMLTextAreaElement;
	// The browser runs microtasks after each listener of an event it
	// dispatches itself (typing, Playwright's insertText), so a sync render
	// scheduled by a document listener runs before React's own listener
	// at the root. jsdom doesn't: this listener (after the net's) does it.
	const checkpoint = () => flushSync(() => {});
	document.addEventListener("input", checkpoint, true);
	try {
		act(() => box.focus());
		// A render on its way (a query's answer, the header on scroll):
		// not flushed yet when the text goes in.
		bump(1);
		// The browser puts the text in, then fires input.
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(box, "Half a thought");
		act(() => {
			box.dispatchEvent(new Event("input", { bubbles: true }));
		});
	} finally {
		document.removeEventListener("input", checkpoint, true);
	}
	expect(store.get()).toBe("Half a thought");
	expect(box.value).toBe("Half a thought");
});
