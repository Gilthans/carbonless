// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import type { PrOverview } from "../../shared/types";
import { mergeQuery } from "../api";
import { useMergedOverview } from "./mergedOverview";

const open = { state: "OPEN", title: "Cache widgets" } as PrOverview;

function shown(merge: { merged: boolean } | undefined, overview?: PrOverview) {
	const client = new QueryClient();
	if (merge) client.setQueryData(mergeQuery.queryKey, merge as never);
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return renderHook(() => useMergedOverview(overview), { wrapper }).result
		.current;
}

describe("useMergedOverview (CAR-572)", () => {
	it("an open PR the merge's answer says merged shows merged, the rest kept", () => {
		expect(shown({ merged: true }, open)).toEqual({
			...open,
			state: "MERGED",
		});
	});

	it("otherwise the overview as it is: not merged, no merge facts yet, closed, or no overview", () => {
		expect(shown({ merged: false }, open)).toBe(open);
		expect(shown(undefined, open)).toBe(open);
		const closed = { ...open, state: "CLOSED" } as PrOverview;
		expect(shown({ merged: true }, closed)).toBe(closed);
		expect(shown({ merged: true }, undefined)).toBeUndefined();
	});
});
