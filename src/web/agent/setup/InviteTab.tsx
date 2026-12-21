import { CheckIcon, PlugIcon, UnlinkIcon, XIcon } from "@primer/octicons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { AgentStatus } from "../../../shared/agent";
import { MCP_HARNESSES, type McpHarness } from "../../../shared/agentHarnesses";
import { boundReviewId } from "../../api";
import { RelativeTime } from "../../RelativeTime";
import { Spinner, SpinnerIcon } from "../../Spinner";
import {
	agentStatusQuery,
	joinLine,
	joinSetupQuery,
	mcpLine,
	postAgentDetach,
	rejoinLine,
} from "../api";
import { approveTip } from "../JoinBar";
import { useAnswerJoin } from "../useAnswerJoin";
import {
	CopyRow,
	ErrorLine,
	PICK,
	PICKED,
	RELOAD_HINT,
	Step,
	UNPICKED,
} from "./parts";

type McpId = McpHarness["id"];

/** The last harness picked on Invite (my call: remembered like the tab). */
const MCP_HARNESS_KEY = "crb.agentSetup.mcpHarness";

function storedHarness(): McpId {
	try {
		const v = localStorage.getItem(MCP_HARNESS_KEY);
		const h = MCP_HARNESSES.find((x) => x.id === v);
		if (h) return h.id;
	} catch {
		// Storage refused: the default.
	}
	return "claude-code";
}

/**
 * Invite: a session the reviewer already runs joins the review. Step 1
 * adds this crb's /mcp to the session's harness (once per machine), step 2
 * is the sentence to send it, step 3 answers its request to join (the
 * same answer as the join bar's, so either one clears the other). Step 1
 * folds once a join was approved on this machine.
 */
export function InviteTab(props: {
	status: AgentStatus;
	/** Step 1 done on this machine (an approved join): folded. */
	setupDone?: boolean;
}) {
	const { joined } = props.status;
	if (joined && props.status.state === "away") {
		return <AwayView status={props.status} name={joined.name} />;
	}
	return <InviteSteps {...props} />;
}

/**
 * A joined session lost its watcher (CAR-495): its token still works, so
 * the reviewer sends it the rejoin line; or revokes it (Detach) and gets
 * the regular Invite back once the status says no session.
 */
function AwayView(props: { status: AgentStatus; name: string }) {
	const id = boundReviewId();
	const client = useQueryClient();
	const [pressed, setPressed] = useState(false);
	const revoke = useMutation({
		mutationFn: postAgentDetach,
		onMutate: () => setPressed(true),
		onError: () => setPressed(false),
		onSettled: () =>
			void client.invalidateQueries({ queryKey: agentStatusQuery.queryKey }),
	});
	const seen = props.status.seen;
	return (
		<div data-testid="join-away" className="flex min-w-0 flex-col gap-4">
			<div className="flex min-w-0 items-start gap-3 rounded-lg border border-warn bg-raised p-3.5">
				<span
					aria-hidden
					className="flex size-9 shrink-0 items-center justify-center rounded-full bg-agent-edge text-warn"
				>
					<UnlinkIcon size={16} />
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate text-sm font-semibold text-ink">
						{props.name}
					</span>
					<span data-testid="join-away-what" className="text-xs text-muted">
						Lost its watch
						{seen && (
							<>
								{" · "}
								<RelativeTime iso={seen} />
							</>
						)}
					</span>
				</div>
				<span className="shrink-0 text-[11px] font-semibold tracking-[0.08em] text-warn uppercase">
					Away
				</span>
			</div>
			<p className="text-[13px] text-muted">Send this to your agent</p>
			{id && (
				<CopyRow
					label="Rejoin line"
					testId="rejoin-line"
					value={rejoinLine(window.location.origin, id)}
				/>
			)}
			{revoke.error && <ErrorLine>{revoke.error.message}</ErrorLine>}
			<div className="flex justify-end">
				<button
					type="button"
					aria-busy={pressed || undefined}
					aria-label={pressed ? "Revoking…" : "Revoke & Invite Another Session"}
					disabled={pressed}
					onClick={() => revoke.mutate()}
					className="flex min-h-10 items-center gap-1.5 rounded-md border border-line-strong px-3.5 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
				>
					{pressed ? (
						<SpinnerIcon size={16} />
					) : (
						<XIcon size={16} aria-hidden />
					)}
					Revoke &amp; Invite Another Session
				</button>
			</div>
		</div>
	);
}

/** Invite's three steps: setup, the line to send, the request to answer. */
function InviteSteps(props: { status: AgentStatus; setupDone?: boolean }) {
	const setup = useQuery(joinSetupQuery);
	const id = boundReviewId();
	const origin = window.location.origin;
	const [harness, setHarness] = useState<McpId>(storedHarness);
	const pick = (h: McpId) => {
		setHarness(h);
		try {
			localStorage.setItem(MCP_HARNESS_KEY, h);
		} catch {
			// Remembered for this opening only.
		}
	};
	return (
		<>
			<p className="text-sm text-ink-soft">
				Invite a session you already created to join the review.
			</p>
			<Step n={1} title="One-time setup" done={props.setupDone}>
				<fieldset className="m-0 min-w-0 border-0 p-0">
					<legend className="sr-only">Harness</legend>
					<div className="flex flex-wrap gap-1.5">
						{MCP_HARNESSES.map((h) => (
							<button
								key={h.id}
								type="button"
								aria-pressed={harness === h.id}
								onClick={() => pick(h.id)}
								className={`${PICK} font-medium whitespace-nowrap ${
									harness === h.id ? PICKED : UNPICKED
								}`}
							>
								{h.label}
							</button>
						))}
					</div>
				</fieldset>
				{setup.data ? (
					<CopyRow
						label="Setup line"
						testId="join-setup-line"
						value={mcpLine(harness, origin, setup.data.key)}
						hint={harness === "claude-code" ? RELOAD_HINT : undefined}
					/>
				) : setup.isError ? (
					<ErrorLine>{setup.error.message}</ErrorLine>
				) : (
					<div aria-busy="true" className="flex h-10 items-center">
						<Spinner label="Loading the setup line" size={14} />
					</div>
				)}
			</Step>
			<Step n={2} title="Invite your agent">
				<p className="text-[13px] text-muted">
					Send this instruction to your agent
				</p>
				{id && (
					<CopyRow
						label="Join line"
						testId="join-line"
						value={joinLine(origin, id)}
					/>
				)}
			</Step>
			<Step n={3} title="Approve">
				{props.status.joinRequest ? (
					<RequestCard
						key={props.status.joinRequest.id}
						status={props.status}
						request={props.status.joinRequest}
					/>
				) : (
					<NoRequest />
				)}
			</Step>
		</>
	);
}

/**
 * A session's request to join: its name, harness, machine and when it
 * asked, with Decline and Approve (what the join bar posts). A refusal
 * from another server shows here.
 */
function RequestCard(props: {
	status: AgentStatus;
	request: NonNullable<AgentStatus["joinRequest"]>;
}) {
	const { request } = props;
	const { press, done, refused, pending, approving, error } = useAnswerJoin();
	// Answered here (or in another tab): gone until the status moves on.
	if (done === request.id) return <NoRequest />;
	const tip = approveTip(props.status);
	const stopped = refused?.request.id === request.id ? refused.error : null;
	const who = [request.harness, request.machine].filter(Boolean).join(" · ");
	return (
		<div
			data-testid="join-request-card"
			className="flex min-w-0 flex-col gap-3 rounded-lg border border-warn bg-raised p-3.5"
		>
			<div className="flex min-w-0 items-start gap-3">
				<span
					aria-hidden
					className="flex size-9 shrink-0 items-center justify-center rounded-full bg-agent-edge text-ink"
				>
					<PlugIcon size={16} />
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate text-sm font-semibold text-ink">
						{request.name}
					</span>
					<span className="text-xs break-words text-muted">
						{who} · asked <RelativeTime iso={request.at} />
					</span>
					{tip !== "Approve" && (
						<span className="text-xs text-muted">{tip}</span>
					)}
				</div>
				<span className="shrink-0 text-[11px] font-semibold tracking-[0.08em] text-warn uppercase">
					Waiting
				</span>
			</div>
			{(stopped || error) && <ErrorLine>{stopped ?? error?.message}</ErrorLine>}
			<div className="flex justify-end gap-2">
				<button
					type="button"
					aria-busy={approving === false || undefined}
					disabled={pending}
					onClick={() => press(request, false)}
					className="flex h-10 items-center gap-1.5 rounded-md border border-line-strong px-3.5 text-sm font-medium text-ink-soft hover:bg-overlay hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
				>
					{approving === false ? (
						<SpinnerIcon size={14} />
					) : (
						<XIcon size={16} aria-hidden />
					)}
					Decline
				</button>
				<button
					type="button"
					aria-busy={approving === true || undefined}
					disabled={pending}
					onClick={() => press(request, true)}
					className="flex h-10 items-center gap-1.5 rounded-md bg-ok-fill px-4 text-sm font-semibold text-canvas hover:brightness-110 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
				>
					{approving === true ? (
						<SpinnerIcon size={14} />
					) : (
						<CheckIcon size={16} aria-hidden />
					)}
					Approve
				</button>
			</div>
		</div>
	);
}

/** Step 3 with no request: a dashed row, a hollow dot. */
function NoRequest() {
	return (
		<div
			data-testid="join-request-none"
			className="flex min-h-12 items-center gap-2.5 rounded-lg border border-dashed border-edge px-3.5 text-[13px] text-muted"
		>
			<span
				aria-hidden
				className="size-2 shrink-0 rounded-full border-2 border-line-strong"
			/>
			No agent requesting to join
		</div>
	);
}
