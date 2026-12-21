export const E2E_DURATIONS_FILE: string;
export type E2eDurations = Record<string, number>;
export function unitKey(project: string, file: string): string;
export function readE2eDurations(root: string): E2eDurations;
export function parseShard(value: string | undefined): {
	index: number;
	count: number;
};
export function planShards(
	keys: string[],
	durations: E2eDurations,
	count: number,
): string[][];
export function shardMatchers(
	root: string,
	projects: { name: string; testDir: string }[],
	index: number,
	count: number,
): Record<string, RegExp>;
