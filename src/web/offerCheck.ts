import {
	type QueryClient,
	useIsFetching,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import {
	type CheckRequest,
	TAB_HEADER,
	type UpdateInfo,
} from "../shared/update";
import { fetchJson } from "./api";
import type { TooltipTriggerProps } from "./Tooltip";

/** The update on offer and crb's update state (`/api/update`). */
export const UPDATE_KEY = ["update"] as const;

/** This page's id: in its busy reports, and on its update polls (TAB_HEADER). */
export const TAB = (() => {
	try {
		return globalThis.crypto.randomUUID();
	} catch {
		return `tab-${Math.random().toString(36).slice(2)}`;
	}
})();

export const fetchUpdate = () =>
	fetchJson<UpdateInfo>("/api/update", {
		cache: "no-store",
		headers: { [TAB_HEADER]: TAB },
	});

/** The offer's soft check under way (outside UPDATE_KEY: never one of its reads). */
export const OFFER_CHECK_KEY = ["update-offer-check"] as const;

/**
 * Checks for a newer version once more (CAR-422), so the offer the
 * reviewer is about to open is the newest: a soft check, which crb skips
 * when one finished moments ago (every tab shares that), and one at a
 * time from this page. Its answer replaces the info in place; a failure
 * changes nothing (the toast stays silent about checks).
 */
export function checkOffer(client: QueryClient): void {
	void client
		.fetchQuery({
			queryKey: OFFER_CHECK_KEY,
			queryFn: () =>
				fetchJson<UpdateInfo>("/api/update/check", {
					method: "POST",
					cache: "no-store",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ soft: true } satisfies CheckRequest),
				}),
			staleTime: 0,
			gcTime: 0,
			retry: false,
		})
		.then((answer) => client.setQueryData(UPDATE_KEY, answer))
		.catch(() => {});
}

/** The offer's check: start one, and whether one is under way. */
export function useOfferCheck(): { check: () => void; checking: boolean } {
	const client = useQueryClient();
	const checking = useIsFetching({ queryKey: OFFER_CHECK_KEY }) > 0;
	const check = useCallback(() => checkOffer(client), [client]);
	return { check, checking };
}

/** A tooltip trigger's props that also check the offer on hover and focus. */
export const checkingTrigger = (
	trigger: TooltipTriggerProps,
	check: () => void,
): TooltipTriggerProps => ({
	...trigger,
	onMouseEnter: () => {
		trigger.onMouseEnter();
		check();
	},
	onFocus: (e) => {
		trigger.onFocus(e);
		check();
	},
});
