import { type KeyboardEvent, type ReactNode, useRef } from "react";
import type { Score, Shown } from "../../shared/triage";
import { Spinner } from "../Spinner";
import { fieldName } from "./focusField";
import { SCORE_INK, SCORES, scoreTone } from "./score";
import { useFieldEdit, useLeave } from "./useFieldEdit";
import type { EditTriage } from "./useTriage";

/**
 * A dimension's score, set by hand: a radio group of 1 to 5 (CAR-604). A
 * press saves at once. The arrows only move the choice, which Enter,
 * Space or leaving the group saves: a save is for good, never one per
 * key. A refused score stays picked, with why, until it is pressed again.
 */
export function ScorePicker(props: {
	/** The dimension's name. */
	name: string;
	shown: Shown<Score>;
	target: { kind: "dimension"; id: string };
	edit: EditTriage;
}): ReactNode {
	const { name, shown, target, edit } = props;
	const score = useFieldEdit({
		shown,
		target,
		field: "score",
		what: name,
		edit,
	});
	const { out, error } = score.state;
	const byArrow = useRef(false);
	const pick = (n: Score) => {
		score.change(n);
		score.save();
	};
	const onKeyDown = (e: KeyboardEvent) => {
		byArrow.current = e.key.startsWith("Arrow");
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		pick(score.value);
	};
	const leave = useLeave(() => {
		const { draft, error: refused } = score.read();
		if (draft !== null && refused === null) score.save();
	});
	return (
		<div className="min-w-0">
			{/* The spinner after it on a phone, before it at the row's right end. */}
			<div className="flex items-center gap-2 sm:flex-row-reverse">
				<div
					{...leave}
					role="radiogroup"
					aria-label={`Score of ${name}`}
					data-triage-field={fieldName(target, "score")}
					onKeyDown={onKeyDown}
					onKeyUp={() => {
						byArrow.current = false;
					}}
					className="flex overflow-hidden rounded-md outline outline-line-strong -outline-offset-1"
				>
					{SCORES.map((n) => (
						<label
							key={n}
							className={`flex size-10 cursor-pointer items-center justify-center font-mono text-base font-bold has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-accent ${
								n === score.value
									? `bg-pressed ${SCORE_INK[scoreTone(n)]}`
									: "text-muted hover:bg-overlay hover:text-ink"
							}`}
						>
							<input
								type="radio"
								// By its id: two dimensions may have one name.
								name={`score-${target.id}`}
								value={n}
								aria-label={String(n)}
								checked={n === score.value}
								onChange={() => score.change(n)}
								onClick={() => {
									if (!byArrow.current) pick(n);
								}}
								className="sr-only"
							/>
							{n}
						</label>
					))}
				</div>
				{/* A kept slot: the spinner moves nothing. */}
				<span className="flex w-4 shrink-0">
					{out && <Spinner label="Saving the score" size={16} />}
				</span>
			</div>
			{error && (
				<p role="alert" className="pt-1 text-sm break-words text-bad">
					{error}
				</p>
			)}
		</div>
	);
}
