/** Test helper: a phone, where no media query matches (useMedia). */
import { vi } from "vitest";

export const phone = () =>
	vi.stubGlobal(
		"matchMedia",
		(query: string) =>
			({
				matches: false,
				media: query,
				addEventListener: () => {},
				removeEventListener: () => {},
			}) as unknown as MediaQueryList,
	);
