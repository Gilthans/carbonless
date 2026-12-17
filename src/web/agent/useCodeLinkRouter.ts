import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { reviewQuery, sessionQuery } from "../api";
import { withShownChapter } from "../chapters/usePage";
import type { FilesSearch } from "../files/landing";

const NONE: readonly { number: number; head: string }[] = [];

/**
 * What a code link needs to open a file in Files changed (an agent's reply,
 * a glossary definition): the review's files (only their paths link), its
 * patch sets, and the router's href and navigation for a FilesSearch built
 * from a checked ref (codeLinks.ts). `id` is "" without a router or outside
 * a review: then nothing links.
 */
export function useCodeLinkRouter() {
	const router = useRouter({ warn: false });
	const review = useQuery({ ...reviewQuery(), enabled: false }).data;
	const session = useQuery({ ...sessionQuery, enabled: false }).data;
	const files = useMemo(
		() => new Set(review?.files.map((f) => f.path) ?? []),
		[review],
	);
	const patchsets = session?.patchsets ?? NONE;
	// The review the page shows (`/r/$id`); none outside a review.
	const id =
		router?.state.matches
			.map((m) => (m.params as { id?: string }).id)
			.find((x) => x) ?? "";
	const href = useCallback(
		(search: FilesSearch) =>
			router && id
				? router.buildLocation({
						to: "/r/$id/files",
						params: { id },
						search: withShownChapter(search, router.latestLocation),
					} as never).href
				: "",
		[router, id],
	);
	const go = useCallback(
		(search: FilesSearch) => {
			if (!router || !id) return;
			void router.navigate({
				to: "/r/$id/files",
				params: { id },
				search: withShownChapter(search, router.latestLocation),
			} as never);
		},
		[router, id],
	);
	return { router, id, files, patchsets, href, go };
}
