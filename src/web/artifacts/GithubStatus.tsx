import { AlertIcon, MarkGithubIcon, SkipIcon } from "@primer/octicons-react";
import {
	displayLabel,
	type GithubArtifactsState,
} from "../../shared/artifacts";
import { LabeledIcon } from "../overview/parts";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { safeHref } from "../ui";

/**
 * What GitHub's artifacts are doing, inside the Review Artifacts section
 * (CAR-575): the first read under way (a spinner where the result will
 * appear, never "none"), a read that failed (a quiet icon; it is tried
 * again on the next cycle), and every artifact or version left out, each
 * with why. Text from GitHub (names, creators) renders as text only.
 */

/** Whether there is anything to say (the section shows even with no artifacts). */
export const githubHasNews = (g: GithubArtifactsState | undefined): boolean =>
	g !== undefined &&
	(g.state === "pending" || g.state === "error" || g.skipped.length > 0);

/**
 * The GitHub mark for something that came from GitHub, a link to the
 * artifact's page there when `url` is a safe one, named in its tooltip.
 */
export function GithubMark(props: {
	label: string;
	url: string | null | undefined;
	className?: string;
}) {
	const href = safeHref(props.url ?? undefined);
	if (!href) {
		return (
			<LabeledIcon
				icon={MarkGithubIcon}
				label={props.label}
				className={props.className ?? "text-muted"}
			/>
		);
	}
	return (
		<Tooltip content={props.label} describe={false}>
			{(trigger) => (
				<a
					{...trigger}
					href={href}
					target="_blank"
					rel="noreferrer noopener"
					aria-label={props.label}
					className={`relative inline-flex shrink-0 items-center rounded-sm after:absolute after:top-1/2 after:left-1/2 after:h-10 after:w-8 after:-translate-x-1/2 after:-translate-y-1/2 hover:text-ink focus-visible:outline-2 focus-visible:outline-accent ${props.className ?? "text-muted"}`}
				>
					<MarkGithubIcon size={16} aria-hidden />
				</a>
			)}
		</Tooltip>
	);
}

/** The rows under the Review Artifacts title: loading, failed, skipped. */
export function GithubStatus(props: {
	github: GithubArtifactsState | undefined;
	/** The tree's rows are tighter than the list's. */
	compact?: boolean;
	/** Prefix of the test ids (the tree's own differs from the list's). */
	testId?: string;
}) {
	const id = props.testId ?? "github-artifacts";
	const { github } = props;
	if (!githubHasNews(github) || !github) return null;
	const pad = props.compact ? "px-2" : "";
	return (
		<ul
			data-testid={`${id}-status`}
			aria-busy={github.state === "pending" || undefined}
			className="space-y-1"
		>
			{github.state === "pending" && (
				<li className={`flex min-h-8 items-center text-sm text-muted ${pad}`}>
					<Spinner label="Importing GitHub artifacts" size={12} />
				</li>
			)}
			{github.state === "error" && (
				<li
					data-testid={`${id}-error`}
					className={`flex min-h-8 items-center text-sm ${pad}`}
				>
					<LabeledIcon
						icon={AlertIcon}
						label={`GitHub artifacts couldn't be read${github.error ? `: ${displayLabel(github.error, 200)}` : ""}`}
						className="text-warn"
					/>
				</li>
			)}
			{github.skipped.map((s) => {
				// GitHub's text: no control or bidi character, cut short.
				const what = s.name
					? `${displayLabel(s.creator)}/${displayLabel(s.name)}`
					: "";
				const reason = displayLabel(s.reason, 120);
				return (
					<li
						key={`${s.number}:${s.reason}`}
						data-testid={`${id}-skipped`}
						className={`flex min-h-8 min-w-0 items-center gap-2 text-sm text-muted ${pad}`}
					>
						<LabeledIcon
							icon={SkipIcon}
							label={`Not imported: ${reason}`}
							className="text-warn"
						/>
						{what && <span className="min-w-0 truncate">{what}</span>}
						<span className="min-w-0 break-words text-faint">{reason}</span>
					</li>
				);
			})}
		</ul>
	);
}
