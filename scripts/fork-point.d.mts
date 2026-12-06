/** The base given, else $CRB_BASE, else the fork point. */
export function defaultBase(
	given?: string,
	cwd?: string,
	env?: NodeJS.ProcessEnv,
): string;
