import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { ShownAnalysis } from "../../shared/triage";
import { artifactsQuery, overviewQuery } from "../api";
import { useThreads } from "../threads/useThreads";
import type { SourceFacts } from "./sourceTarget";

/**
 * What the chips of an analysis's evidence need of the PR: its CI checks
 * (the Overview's own read), its review threads and its artifacts, each
 * asked for only when a source names one. undefined until it is in.
 */
export function useSourceFacts(analysis: ShownAnalysis): SourceFacts {
	const sources = [...analysis.value, ...analysis.safety].flatMap(
		(e) => e.sources,
	);
	const needs = (key: "artifact" | "comment") => sources.some((s) => key in s);
	// The overview is the page's own (TriagePage reads it): only looked at here.
	const overview = useQuery({ ...overviewQuery, enabled: false }).data;
	const threads = useThreads(needs("comment") ? overview?.readId : undefined);
	const artifacts = useQuery({
		...artifactsQuery(null),
		enabled: needs("artifact"),
	}).data;
	const checks = overview?.checks;
	const threadList = threads.view?.threads;
	return useMemo(
		() => ({
			checks,
			threads: threadList,
			artifacts: artifacts && {
				revision: artifacts.revision,
				files: artifacts.files,
			},
		}),
		[checks, threadList, artifacts],
	);
}
