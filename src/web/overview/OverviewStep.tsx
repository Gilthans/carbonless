import type { ReactNode } from "react";
import { StepText, useLoadingStep } from "../loadingStep";

/**
 * What the PR's read waits on, once it is slow (CAR-296): laid over the
 * loading bars at `className`'s place, so nothing moves as it comes and
 * goes. Its parent is `relative`.
 */
export function OverviewStep(props: { className: string }): ReactNode {
	const { step } = useLoadingStep(
		"overview",
		(r) => r.method === "GET" && /\/overview(?:\?|$)/.test(r.path),
		true,
	);
	return (
		<p
			aria-live="polite"
			data-testid="overview-step"
			className={`absolute inset-x-px z-10 bg-surface px-4 py-1.5 text-xs break-words text-muted empty:p-0 ${props.className}`}
		>
			{step && <StepText step={step} />}
		</p>
	);
}
