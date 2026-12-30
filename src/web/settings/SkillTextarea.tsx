import { type KeyboardEvent, useLayoutEffect, useRef } from "react";
import { SkillHint, useSkillPicker } from "../agent/SkillPicker";

/**
 * Settings' text field for a prompt or question, growing to fit its text,
 * with the agent's skill picker (`/` at its start opens the latest list
 * crb has). One-tap questions' entries and the Overview's two prompts
 * share it. `onKeyDown` sees a key the picker didn't take.
 */
export function SkillTextarea(props: {
	value: string;
	onChange: (text: string) => void;
	label: string;
	testId: string;
	onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
	onBlur?: () => void;
	invalid?: boolean;
	/** Focus it on mount, the cursor at its end. */
	autoFocus?: boolean;
	rows?: number;
	describedBy?: string;
}) {
	const { value, onChange } = props;
	const box = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		const el = box.current;
		if (!el || !props.autoFocus) return;
		el.focus({ preventScroll: true });
		el.setSelectionRange(el.value.length, el.value.length);
	}, [props.autoFocus]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measured as the text changes.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + 2}px`;
	}, [value]);
	const skills = useSkillPicker({
		text: value,
		setText: onChange,
		box,
		source: "latest",
	});
	return (
		<div className="relative min-w-0">
			<textarea
				ref={box}
				aria-label={props.label}
				aria-describedby={props.describedBy}
				data-testid={props.testId}
				rows={props.rows ?? 1}
				value={value}
				onChange={(e) => onChange(e.target.value)}
				onKeyDown={(e) => {
					if (skills.onKeyDown(e)) return;
					props.onKeyDown?.(e);
				}}
				onBlur={props.onBlur}
				aria-invalid={props.invalid || undefined}
				{...skills.boxProps}
				className="block max-h-96 min-h-10 w-full min-w-0 resize-none rounded-md border border-line-strong bg-surface px-2 py-2 text-sm leading-normal text-ink focus-visible:border-accent focus-visible:outline-2 focus-visible:outline-accent"
			/>
			<SkillHint
				text={value}
				hint={skills.placeholder}
				className="rounded-md px-2 py-2 text-sm leading-normal"
			/>
			{skills.picker}
		</div>
	);
}
