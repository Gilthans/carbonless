type Json = Record<string, unknown>;
interface Pkg {
	version: string;
}

export const PERMISSIONS: string[];
export function extensionId(key: string): string;
export function manifestFor(
	base: Json,
	pkg: Pkg,
	opts: { store: boolean },
): Json;
export function manifestProblems(
	manifest: Json,
	pkg: Pkg,
	opts: { store: boolean; key?: string },
): string[];
export function zip(entries: [string, Buffer][]): Buffer;
export function unzip(buf: Buffer): [string, Buffer][];
export function zipName(version: string): string;
export function writeOutputs(root?: string, opts?: { mode?: string }): void;
export function checkOutputs(root?: string): string[];
export const FONT_LICENCES: Record<string, { from: string; to: string }>;
export const ZIP_MAX_BYTES: number;
export function testBuildProblems(root?: string): string[];
export const WEB_ACCESSIBLE: { resources: string[]; matches: string[] }[];
export const TEST_HOOKS: string[];
