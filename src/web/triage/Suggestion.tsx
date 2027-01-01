import { CheckIcon, SparkleFillIcon, XIcon } from "@primer/octicons-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { DecideInput, SuggestionField, Target } from "../../shared/triage";
import { LabeledIcon } from "../overview/parts";
import { Spinner } from "../Spinner";
import { focusField, focusLost } from "./focusField";

type Choice = DecideInput["decision"];

/** What the page looks for to scroll to the first suggestion. */
export const SUGGESTION = "[data-triage-suggestion]";

const BUTTON =
	"inline-flex h-10 items-center gap-1.5 rounded-md px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-accent";

/**
 * What the agent would now say where the reviewer edited (CAR-604,
 * decision 11), in teal under the reviewer's value: its value (`children`,
 * already safe to draw), its reason, Accept and Dismiss.
 */
export function Suggestion(props: {
	/** What it is for: "Fixability". */
	what: string;
	/** The field it is about: the keyboard goes there once it is decided. */
	target: Target;
	field: SuggestionField;
	/** The agent's reason, plain text. */
	why: string;
	/** Absent: nothing can be written here. */
	decide?: ((choice: Choice) => Promise<unknown>) | undefined;
	children: ReactNode;
}): ReactNode {
	const { what, decide } = props;
	const [out, setOut] = useState<Choice | null>(null);
	const [error, setError] = useState<string | null>(null);
	// Accepted or dismissed, the row goes: nothing to set on it by then.
	const here = useRef(true);
	const row = useRef<HTMLDivElement>(null);
	useEffect(() => {
		here.current = true;
		return () => {
			here.current = false;
		};
	}, []);
	const press = (choice: Choice) => {
		if (!decide || out) return;
		const had = row.current?.contains(document.activeElement) === true;
		setOut(choice);
		setError(null);
		decide(choice)
			.then(() => {
				if (had && focusLost()) focusField(props.target, props.field);
			})
			.catch((e: Error) => here.current && setError(e.message))
			.finally(() => here.current && setOut(null));
	};
	const button = (
		choice: Choice,
		label: string,
		Icon: typeof CheckIcon,
		tone: string,
	) => (
		<button
			type="button"
			aria-label={`${label} the suggestion for ${what}`}
			aria-disabled={out !== null || undefined}
			onClick={() => press(choice)}
			className={`${BUTTON} ${tone}`}
		>
			{/* The spinner takes the icon's place: nothing moves. */}
			{out === choice ? (
				<Spinner label="Saving your answer" size={16} />
			) : (
				<Icon size={16} aria-hidden />
			)}
			{label}
		</button>
	);
	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset is for a form's fields.
		<div
			ref={row}
			role="group"
			aria-label={`Your agent suggests, for ${what}`}
			data-triage-suggestion=""
			tabIndex={-1}
			className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-agent-edge bg-agent/50 px-3 py-1.5 text-sm text-ink-soft focus-visible:outline-2 focus-visible:outline-accent"
		>
			<div className="flex min-w-0 flex-1 basis-60 items-start gap-2 py-1">
				<LabeledIcon
					icon={SparkleFillIcon}
					label="Your agent suggests"
					className="mt-0.5 text-agent-ink"
				/>
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
					<div className="max-w-full min-w-0 break-words text-ink">
						{props.children}
					</div>
					<p className="min-w-0 flex-1 basis-48 break-words">{props.why}</p>
				</div>
			</div>
			{decide && (
				<span className="ml-auto flex shrink-0 gap-1">
					{button(
						"accepted",
						"Accept",
						CheckIcon,
						"border border-line-strong text-ink hover:bg-overlay",
					)}
					{button(
						"dismissed",
						"Dismiss",
						XIcon,
						"text-ink-soft hover:bg-overlay hover:text-ink",
					)}
				</span>
			)}
			{error && (
				<p role="alert" className="w-full pb-1 break-words text-bad">
					{error}
				</p>
			)}
		</div>
	);
}
