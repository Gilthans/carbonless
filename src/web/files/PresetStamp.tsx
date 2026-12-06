import { BookmarkIcon, BookmarkSlashIcon } from "@primer/octicons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { SessionInfo } from "../../shared/types";
import { presetQuery } from "../api";
import { presetWarns } from "../overview/PresetBanner";
import { useReviewId } from "../reviewId";
import { Tooltip } from "../Tooltip";

/**
 * PR presets (CAR-334): the stamp beside the patch set graph on a review
 * whose PR carries a preset: one glance says its marks aren't all the
 * reviewer's. A link to the Overview's banner; warn-colored when the
 * banner warns.
 */
export function PresetStamp(props: { session: SessionInfo }): ReactNode {
	const id = useReviewId();
	const fresh = useQuery({
		...presetQuery,
		enabled: Boolean(props.session.preset),
	});
	const p = fresh.data ?? props.session.preset;
	if (!p) return null;
	const warn = presetWarns(p);
	const label = `Pre-made marks · ${p.name}`;
	const Icon = p.state === "error" ? BookmarkSlashIcon : BookmarkIcon;
	return (
		<Tooltip content={label} describe={false}>
			{(trigger) => (
				<Link
					{...trigger}
					to="/r/$id"
					params={{ id }}
					aria-label={label}
					data-testid="preset-stamp"
					className={`flex size-10 shrink-0 items-center justify-center rounded-md hover:bg-overlay focus-visible:outline-2 focus-visible:outline-accent ${
						warn ? "text-warn" : "text-accent"
					}`}
				>
					<Icon size={16} aria-hidden />
				</Link>
			)}
		</Tooltip>
	);
}
