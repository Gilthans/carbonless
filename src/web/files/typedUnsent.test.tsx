// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { resetRepliesTyped } from "../agent/agentWrites";
import { resetAgentDrafts, setAgentDraft } from "../agent/threadAgent";
import { resetTypedFields, typedFieldsDirty } from "../typedFields";
import { useTypedUnsent, useUnsaved } from "./useSetStates";

function both() {
	const client = new QueryClient();
	const wrapper = (props: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{props.children}</QueryClientProvider>
	);
	return renderHook(
		() => ({ unsaved: useUnsaved(), typed: useTypedUnsent() }),
		{ wrapper },
	);
}

afterEach(() => {
	cleanup();
	resetAgentDrafts();
	resetRepliesTyped();
	resetTypedFields();
	document.body.innerHTML = "";
});

/** Types `text` into `field` as a reviewer does: focus, then input. */
function type(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
	field.focus();
	field.value = text;
	field.dispatchEvent(new Event("input", { bubbles: true }));
}

/** type(), then the net's look after the event (it never renders during one: CAR-500). */
async function typeSeen(
	field: HTMLInputElement | HTMLTextAreaElement,
	text: string,
) {
	await act(async () => {
		type(field, text);
		await new Promise((r) => setTimeout(r, 0));
	});
}

describe("unsent text (CAR-423)", () => {
	for (const [box, key] of [
		["a thread's Ask agent box", "PRRT_1"],
		["the review conversation's Ask agent… box", ":review"],
	] as const) {
		it(`${box}: kept only in memory, so leaving asks and an auto-install waits`, () => {
			const { result } = both();
			expect(result.current).toEqual({ unsaved: false, typed: false });
			act(() => setAgentDraft(key, "why this?"));
			expect(result.current).toEqual({ unsaved: true, typed: true });
			act(() => setAgentDraft(key, "  "));
			expect(result.current).toEqual({ unsaved: false, typed: false });
		});
	}

	it("any other field typed into (a glossary pane, a one-tap question): an auto-install waits until it is cleared or closed", async () => {
		const { result } = both();
		const area = document.createElement("textarea");
		const input = document.createElement("input");
		document.body.append(area, input);
		await typeSeen(area, "a definition");
		expect(result.current.typed).toBe(true);
		expect(typedFieldsDirty()).toBe(true);
		await typeSeen(area, "");
		expect(result.current.typed).toBe(false);
		await typeSeen(input, "a question");
		expect(result.current.typed).toBe(true);
		// The pane closes: the field leaves the page.
		await act(async () => {
			input.remove();
			document.body.click();
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(result.current.typed).toBe(false);
	});

	it("a field put back to what it held when focused, or a search box, doesn't count", () => {
		both();
		const input = document.createElement("input");
		input.value = "saved term";
		const search = document.createElement("input");
		search.type = "search";
		document.body.append(input, search);
		type(input, "saved term!");
		expect(typedFieldsDirty()).toBe(true);
		type(input, "saved term");
		expect(typedFieldsDirty()).toBe(false);
		type(search, "needle");
		expect(typedFieldsDirty()).toBe(false);
	});

	it('lookup boxes don\'t count: data-unsent="ignore" (on the field or a container), a combobox, a searchbox (fix round 2, SF2)', () => {
		both();
		const marked = document.createElement("input");
		marked.dataset.unsent = "ignore";
		const box = document.createElement("div");
		box.dataset.unsent = "ignore";
		const inside = document.createElement("input");
		box.append(inside);
		const combo = document.createElement("input");
		combo.setAttribute("role", "combobox");
		const searchbox = document.createElement("textarea");
		searchbox.setAttribute("role", "searchbox");
		const plain = document.createElement("input");
		document.body.append(marked, box, combo, searchbox, plain);
		for (const field of [marked, inside, combo, searchbox]) {
			type(field, "#12");
			expect(typedFieldsDirty()).toBe(false);
		}
		type(plain, "#12");
		expect(typedFieldsDirty()).toBe(true);
	});
});
