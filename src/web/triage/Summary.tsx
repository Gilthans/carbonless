import type { ReactNode } from "react";
import type { Shown } from "../../shared/triage";
import { AgentMarkdown } from "../agent/AgentMarkdown";
import { CARD } from "./Dimensions";
import { Editable } from "./Editable";
import { Suggestion } from "./Suggestion";
import { backTo, type Triage } from "./useTriage";

const TARGET = { kind: "summary" } as const;
const NAME = "the summary";

/** What the PR does, in the agent's words or the reviewer's: the paragraph alone (CAR-604). */
export function Summary(props: {
	summary: Shown<string>;
	/** The commit the agent read: its code links open there. */
	head: string;
	triage: Triage | null;
}): ReactNode {
	const { summary, triage } = props;
	const suggested = summary.suggestion;
	const markdown = (text: string) => (
		<AgentMarkdown text={text} head={props.head} />
	);
	return (
		<section aria-label="Summary" className={`${CARD} space-y-2 text-ink`}>
			<Editable
				shown={summary}
				target={TARGET}
				field="text"
				name={NAME}
				edit={triage?.edit}
			>
				{markdown}
			</Editable>
			{suggested && (
				<Suggestion
					key={suggested.value}
					what={NAME}
					target={TARGET}
					field="text"
					why={suggested.why}
					decide={
						triage
							? (decision) =>
									triage.decide(
										{
											target: TARGET,
											field: "text",
											value: suggested.value,
											decision,
										},
										decision === "accepted"
											? { what: NAME, change: backTo(TARGET, "text", summary) }
											: undefined,
									)
							: undefined
					}
				>
					{markdown(suggested.value)}
				</Suggestion>
			)}
		</section>
	);
}
