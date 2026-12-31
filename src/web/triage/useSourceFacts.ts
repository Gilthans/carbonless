import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import type { ShownAnalysis, TriageView } from "../../shared/triage";
import {
	artifactsQuery,
	overviewQuery,
	reviewQuery,
	sessionQuery,
} from "../api";
import type { Fact, SourceFacts } from "./sourceTarget";

/** A query's answer as a fact: asked and not answered is pending, never empty. */
export function factOf<T, U>(
	query: UseQueryResult<T>,
	value: (data: T) => U | undefined,
): Fact<U> {
	// What is known stays known: a later read that failed (in the
	// background) doesn't make it failed.
	const data = query.data === undefined ? undefined : value(query.data);
	if (data !== undefined) return { state: "ready", value: data };
	return query.isError
		? { state: "failed", reason: query.error.message }
		: { state: "pending" };
}

/**
 * What the chips of an analysis's evidence need of the PR (CAR-604): its
 * files and patch sets, its address, its artifacts (each asked for only
 * when a source names one), and what the server read for the checks,
 * comments and links (`links`). Each is pending, failed or in: the chips
 * never take a read not in for an empty answer.
 */
export function useSourceFacts(
	analysis: ShownAnalysis,
	links: TriageView["sourceLinks"] | undefined,
): SourceFacts {
	const sources = [...analysis.value, ...analysis.safety].flatMap(
		(e) => e.sources,
	);
	const needs = (key: "artifact" | "file") => sources.some((s) => key in s);
	const review = useQuery({ ...reviewQuery(), enabled: needs("file") });
	// The page's own reads (the app and TriagePage ask for them): only looked at here.
	const session = useQuery({ ...sessionQuery, enabled: false });
	const overview = useQuery({ ...overviewQuery, enabled: false });
	const artifacts = useQuery({
		...artifactsQuery(null),
		enabled: needs("artifact"),
	});
	const diff = factOf(review, (r) => r);
	const sessionFact = factOf(session, (s) => s);
	const prUrl = factOf(overview, (o) => o.url);
	const artifactsFact = factOf(artifacts, (a) => ({
		revision: a.revision,
		importing: a.github.state === "pending",
		githubError:
			a.github.state === "error"
				? (a.github.error ?? "GitHub's artifacts couldn't be read")
				: null,
		files: a.files,
	}));
	return {
		diff:
			diff.state !== "ready"
				? diff
				: sessionFact.state !== "ready"
					? sessionFact
					: {
							state: "ready",
							value: {
								paths: new Set(diff.value.files.map((f) => f.path)),
								patchsets: sessionFact.value.patchsets,
								currentHead: sessionFact.value.snapshotHead,
							},
						},
		prUrl,
		artifacts: artifactsFact,
		links,
	};
}
