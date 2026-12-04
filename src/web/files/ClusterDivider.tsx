import { FoldIcon } from "@primer/octicons-react";
import { Spinner } from "../Spinner";
import { Tooltip } from "../Tooltip";

/**
 * The line between two layout clusters (CAR-240, spec "Merging and
 * resetting"): a thin rule across the code container, the same whoever
 * made the boundary (a default one, the reviewer's, an agent's), so each
 * box reads as its own. Its own `<tbody>`, between the clusters' rows: no
 * width of its own, no changed line, no controls but `join` when given
 * (the Advanced setting's merge): the same at a default boundary and a
 * custom one. `pending`: its merge is on its way (a spinner in the
 * button's place); `disabled`: another layout edit is.
 */
export function ClusterDivider(props: {
	columns: number;
	join?: () => void;
	pending?: boolean;
	disabled?: boolean;
}) {
	return (
		<tbody data-testid="cluster-divider">
			<tr>
				<td colSpan={props.columns} className="p-0">
					<div className="flex items-center">
						<div className="flex-1 border-t border-dashed border-line-strong" />
						{props.join && (
							<Tooltip content="Merge clusters" describe={false}>
								{(trigger) => (
									<button
										type="button"
										{...trigger}
										aria-label="Merge clusters"
										aria-busy={props.pending || undefined}
										disabled={props.pending || props.disabled}
										onClick={props.join}
										className="flex h-5 w-6 items-center justify-center rounded text-muted hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent pointer-coarse:h-10 pointer-coarse:w-10"
									>
										{props.pending ? (
											<Spinner label="Merging clusters" size={12} />
										) : (
											<FoldIcon size={12} aria-hidden />
										)}
									</button>
								)}
							</Tooltip>
						)}
					</div>
				</td>
			</tr>
		</tbody>
	);
}
