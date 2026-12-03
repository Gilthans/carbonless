export interface SpecTest {
	/** The describe path and the test's title, each as a regex source. */
	titles: string[];
	/** The same, for people: "describe › title". */
	title: string;
	start: number;
	end: number;
	skipsPhone: boolean;
	skipsDesktop: boolean;
	skipped: boolean;
}

export interface SpecScan {
	tests: SpecTest[];
	/** Ranges whose change changes every test listed (by index). */
	scopes: { start: number; end: number; tests: number[] }[];
}

export interface ChangedTest {
	file: string;
	/** The Playwright project for the extension's specs; null for crb's. */
	project: string | null;
	title: string;
	/** Matches this test's Playwright grep title alone. */
	grep: string;
	skipsPhone: boolean;
	skipsDesktop: boolean;
}

export interface FlakeRun {
	projects: string[];
	specs: string[];
	grep: string;
	tests: string[];
}

export function escapeRegex(s: string): string;
export function scanSpec(src: string): SpecScan;
export function changedLines(diff: string): {
	lines: Set<number>;
	gaps: number[];
};
export function touchedTests(
	scan: SpecScan,
	changes: { lines: Set<number>; gaps: number[] },
): number[];
export function changedTests(opts: {
	cwd?: string;
	base: string;
	env?: NodeJS.ProcessEnv;
}): ChangedTest[];
export function planRuns(
	tests: ChangedTest[],
	opts?: { noPhone?: boolean },
): FlakeRun[];
