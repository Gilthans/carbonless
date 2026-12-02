/** The Chrome extension's spec files, as absolute paths. */
export function extensionSpecs(root?: string): string[];

/** Whether a Playwright run with `args` may run the extension's project. */
export function runsExtension(
	args: readonly string[],
	specs?: readonly string[],
): boolean;
