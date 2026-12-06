export interface FlakeArgs {
	runs: number;
	load: number;
	grep: string | undefined;
	projects: string[];
	units: string[];
	specs: string[];
	/** --changed's base ("" for the default); undefined without it. */
	changed: string | undefined;
	/** --list: print what --changed picks, run nothing. */
	list: boolean;
}

/** pnpm flake-check's arguments, or why they can't be used. */
export function parseFlakeArgs(
	argv: readonly string[],
): FlakeArgs | { error: string };
