export function cwsUpload(opts: {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
	publisher: string;
	item: string;
	zip: Uint8Array | string;
	fetch?: (url: string, init?: RequestInit) => Promise<Response>;
	sleep?: (ms: number) => Promise<void>;
	log?: (line: string) => void;
	polls?: number;
	pollMs?: number;
}): Promise<void>;
export function main(
	argv: string[],
	env: Record<string, string | undefined>,
	deps?: {
		fetch?: (url: string, init?: RequestInit) => Promise<Response>;
		sleep?: (ms: number) => Promise<void>;
		log?: (line: string) => void;
	},
): Promise<void>;
