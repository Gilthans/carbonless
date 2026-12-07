import { AlertIcon, ArrowRightIcon } from "@primer/octicons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { PrAttention } from "../../shared/attention";
import type { Person } from "../../shared/home";
import { ApiError } from "../api";
import { homeQuery } from "../home/homeApi";
import { SpinnerIcon } from "../Spinner";
import { Tooltip } from "../Tooltip";
import { ErrorMessage } from "../ui";
import { passTurn } from "./attentionApi";
import { NextLine, useNextLine } from "./NextLine";

/**
 * Pass to… (CAR-47), which replaces Waiting on: the Next line pre-filled
 * with the set but the viewer (nextPrefill "pass"), and Send (an arrow,
 * "Pass"), disabled while the line is empty or a send is out. Send writes
 * the review requests that make the line the set; a refused write keeps
 * the panel open with GitHub's message (`onAnswer` still gets the set as
 * it is), anything else calls `onDone` with the new set. The panel's
 * frame (a popover, the phone's sheet) is the caller's.
 */
export function PassTo(props: {
	owner: string;
	repo: string;
	number: number;
	attention: PrAttention;
	people: Record<string, Person>;
	viewer: string;
	onDone: (a: PrAttention) => void;
	/** Every answer, a refused write's too: the set as GitHub has it now. */
	onAnswer?: (a: PrAttention) => void;
}) {
	const line = useNextLine(props.attention, props.viewer, "pass");
	const [failed, setFailed] = useState<string | null>(null);
	const client = useQueryClient();
	const send = useMutation({
		mutationFn: () =>
			passTurn(props.owner, props.repo, props.number, {
				next: line.value,
				removed: line.removed,
				viewer: props.viewer,
			}),
		onMutate: () => setFailed(null),
		// Refused as built for someone else than the gh login: gh switched
		// account. Home's view (its header, whom it shows as you) is read
		// again (CAR-462).
		onError: (error) => {
			if (error instanceof ApiError && error.write?.code === "writes-off") {
				void client.invalidateQueries({ queryKey: homeQuery.queryKey });
			}
		},
		onSuccess: (answer) => {
			props.onAnswer?.(answer.attention);
			if (answer.failed) setFailed(answer.failed);
			else props.onDone(answer.attention);
		},
	});
	const empty = line.value.length === 0;
	const why = empty
		? "Add someone to pass to"
		: send.isPending
			? "Passing…"
			: "Pass";
	return (
		<div data-testid="pass-to" className="space-y-2 p-1">
			<NextLine
				attention={props.attention}
				viewer={props.viewer}
				mode="pass"
				value={line.value}
				onChange={line.onChange}
				people={props.people}
			/>
			{failed && (
				<p
					role="status"
					data-testid="pass-failed"
					className="flex items-start gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-warn"
				>
					<AlertIcon size={16} aria-hidden className="mt-0.5 shrink-0" />
					<span className="min-w-0 break-words">{failed}</span>
				</p>
			)}
			{send.isError && <ErrorMessage error={send.error} />}
			<div className="flex justify-end">
				<Tooltip content={why} describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Pass"
							aria-disabled={empty || send.isPending || undefined}
							aria-busy={send.isPending || undefined}
							onClick={() => {
								if (!empty && !send.isPending) send.mutate();
							}}
							className="cta flex h-10 w-12 items-center justify-center rounded-md font-semibold text-ink hover:brightness-110 focus-visible:outline-2 focus-visible:outline-accent aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
						>
							{send.isPending ? (
								<SpinnerIcon size={16} />
							) : (
								<ArrowRightIcon size={16} aria-hidden />
							)}
						</button>
					)}
				</Tooltip>
			</div>
		</div>
	);
}
