import { ErrorToast } from "../Toasts";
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
		<ErrorToast
			key={refusal.n}
			testId="layout-refused"
			text={refusal.text}
			onDismiss={dismissLayoutRefusal}
		/>
	);
}
