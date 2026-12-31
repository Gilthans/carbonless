import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import type { Score, Shown, Target } from "../../shared/triage";
import { Spinner } from "../Spinner";
import { SCORE_INK, SCORES, scoreTone } from "./score";
import { backTo, changeTo, type EditTriage } from "./useTriage";

/**
 * A dimension's score, set by hand: a radio group of 1 to 5 (CAR-604). A
 * press saves at once. The arrows only move the choice, which Enter,
 * Space or leaving the group saves: a save is for good, never one per
 * key. A refused score stays picked, with why.
 */
export function ScorePicker(props: {
	/** The dimension's name. */
	name: string;
	shown: Shown<Score>;
	target: Target;
	edit: EditTriage;
	/** As Editable's. */
	onFailed: () => void;
}): ReactNode {
	const { name, shown, target } = props;
	/** The score picked, until the server has it. */
	const [picked, setPicked] = useState<Score | null>(null);
	const [out, setOut] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const latest = useRef<Score | null>(null);
	const byArrow = useRef(false);
	/** Refused: leaving the group doesn't send it again. */
	const refused = useRef<Score | null>(null);
	const value = picked ?? shown.value;
	const save = (score: Score) => {
		setPicked(score);
		if (score === (latest.current ?? shown.value)) {
			if (latest.current === null) setPicked(null);
			return;
		}
		const before = latest.current;
		latest.current = score;
		refused.current = null;
		setOut(true);
		setError(null);
		props
			.edit(changeTo(target, "score", shown, score), {
				what: name,
				change:
					before === null
						? backTo(target, "score", shown)
						: { target, field: "score", value: before },
			})
			.then(() => setPicked((p) => (p === score ? null : p)))
			.catch((e: Error) => {
				if (latest.current !== score) return;
				refused.current = score;
				setError(e.message);
				props.onFailed();
			})
			.finally(() => {
				if (latest.current !== score) return;
				latest.current = null;
				setOut(false);
			});
	};
	const onKeyDown = (e: KeyboardEvent) => {
		byArrow.current = e.key.startsWith("Arrow");
		if (e.key !== "Enter" && e.key !== " ") return;
		e.preventDefault();
		save(value);
	};
	return (
		<div className="min-w-0">
			{/* The spinner after it on a phone, before it at the row's right end. */}
			<div className="flex items-center gap-2 sm:flex-row-reverse">
				<div
					role="radiogroup"
					aria-label={`Score of ${name}`}
					onKeyDown={onKeyDown}
					onKeyUp={() => {
						byArrow.current = false;
					}}
					onBlur={(e) => {
						if (e.currentTarget.contains(e.relatedTarget)) return;
						if (document.activeElement === e.target) return;
						if (picked !== null && picked !== refused.current) save(picked);
					}}
					className="flex overflow-hidden rounded-md outline outline-line-strong -outline-offset-1"
				>
					{SCORES.map((n) => (
						<label
							key={n}
							className={`flex size-10 cursor-pointer items-center justify-center font-mono text-base font-bold has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-accent ${
								n === value
									? `bg-pressed ${SCORE_INK[scoreTone(n)]}`
									: "text-muted hover:bg-overlay hover:text-ink"
							}`}
						>
							<input
								type="radio"
								name={`score-${name}`}
								value={n}
								aria-label={String(n)}
								checked={n === value}
								onChange={() => setPicked(n)}
								onClick={() => {
									if (!byArrow.current) save(n);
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
