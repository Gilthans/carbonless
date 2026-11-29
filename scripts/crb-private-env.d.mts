type Env = Record<string, string | undefined>;
export function ghConfigDir(env?: Env): string;
export function privateCacheDir(dir: string): string;
export function shellQuote(value: string): string;
export function removePrivateCache(dir: string): string;
export function privateDirs(
	dir: string,
	env?: Env,
	platform?: NodeJS.Platform,
): {
	XDG_STATE_HOME: string;
	XDG_CONFIG_HOME: string;
	XDG_CACHE_HOME: string;
	GH_CONFIG_DIR: string;
	PLAYWRIGHT_BROWSERS_PATH?: string;
	CRB_TEST_TRACE_ROOT: string;
};
export function envrc(
	dir: string,
	env?: Env,
	platform?: NodeJS.Platform,
): string;
export function mainConfigFile(env?: Env): string;
export function worktreeHost(env?: Env): { host?: string; problem?: string };
export function writePrivateConfig(
	dir: string,
	port: number,
	host?: string,
): void;
export function removeStaleState(dir: string): void;
export function waitForLiveServer(
	port: number,
	timeoutMs: number,
): Promise<boolean>;
