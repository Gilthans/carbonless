import { AlertIcon, XIcon } from "@primer/octicons-react";
import { ToastSlot } from "../Toasts";
import { Tooltip } from "../Tooltip";
import { dismissLayoutRefusal, useLayoutRefusal } from "./useLayoutEdit";

/**
 * A split, merge or reset the server refused (CAR-240): its reason, until
 * dismissed or the next edit lands. Nothing changed: the clusters on
 * screen are still the stored ones.
 */
export function LayoutToast() {
	const refusal = useLayoutRefusal();
	if (!refusal) return null;
	return (
		<ToastSlot>
			<div
				key={refusal.n}
				role="alert"
				data-testid="layout-refused"
				className="pointer-events-auto flex min-h-12 w-full items-center gap-2 rounded-lg border border-bad/60 bg-raised py-1 pr-1 pl-3 text-sm text-ink shadow-float"
			>
				<AlertIcon size={16} aria-hidden className="shrink-0 text-bad" />
				<span className="min-w-0 flex-1 break-words">{refusal.text}</span>
				<Tooltip content="Dismiss" describe={false}>
					{(trigger) => (
						<button
							type="button"
							{...trigger}
							aria-label="Dismiss"
							onClick={dismissLayoutRefusal}
							className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-faint hover:bg-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							<XIcon size={16} aria-hidden />
						</button>
					)}
				</Tooltip>
			</div>
		</ToastSlot>
	);
}
