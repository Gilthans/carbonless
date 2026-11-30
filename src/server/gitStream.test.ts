import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitError, gitChildren, spawnGitStream } from "./git";

/** spawnGitStream (CAR-189): a git's stdout streamed, failures never a clean end. */
describe("spawnGitStream", () => {
	let repo: string;
	const SIZE = 3_000_000;
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
	let good: string;
	let broken: string;
	let empty: string;
	const body = Buffer.alloc(SIZE, 7);

	beforeAll(() => {
		repo = mkdtempSync(join(tmpdir(), "crb-gitstream-"));
		git("init", "-q", ".");
		const hash = (data: Buffer) => {
			writeFileSync(join(repo, "f"), data);
			return git("hash-object", "-w", "f");
		};
		good = hash(body);
		empty = hash(Buffer.alloc(0));
		// Random bytes, so the loose object is as big as the blob.
		broken = hash(
			Buffer.from(Array.from({ length: SIZE }, (_, i) => (i * 7919) % 251)),
		);
		const file = join(
			repo,
			".git",
			"objects",
			broken.slice(0, 2),
			broken.slice(2),
		);
		chmodSync(file, 0o644);
		// Cut in half: git streams a big loose blob (past core.bigFileThreshold)
		// and fails part way, after it has written bytes.
		truncateSync(file, readFileSync(file).length / 2);
		git("config", "core.bigFileThreshold", "1k");
	});
	afterAll(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	const drain = async (stream: AsyncIterable<Buffer>) => {
		let bytes = 0;
		let biggest = 0;
		for await (const chunk of stream) {
			bytes += chunk.length;
			biggest = Math.max(biggest, chunk.length);
		}
		return { bytes, biggest };
	};

	it("gives every byte in chunks far smaller than the blob, with the head up front", async () => {
		const { stream, head } = await spawnGitStream(
			repo,
			["cat-file", "blob", good],
			{ prefix: 16, expected: SIZE },
		);
		expect(head.length).toBeGreaterThanOrEqual(16);
		const { bytes, biggest } = await drain(stream);
		expect(bytes).toBe(SIZE);
		// Never held whole: no chunk is anywhere near the blob's size.
		expect(biggest).toBeLessThan(SIZE / 8);
		await expect.poll(gitChildren).toEqual([]);
	});

	it("an empty blob is a clean empty stream", async () => {
		const { stream, head } = await spawnGitStream(
			repo,
			["cat-file", "blob", empty],
			{ expected: 0 },
		);
		expect(head.length).toBe(0);
		expect((await drain(stream)).bytes).toBe(0);
	});

	it("a git that fails before its first byte rejects, with its stderr", async () => {
		await expect(
			spawnGitStream(repo, ["cat-file", "blob", "0".repeat(40)]),
		).rejects.toThrow(GitError);
		await expect.poll(gitChildren).toEqual([]);
	});

	it("a git that fails part way destroys the stream: never a clean end", async () => {
		const { stream } = await spawnGitStream(repo, ["cat-file", "blob", broken]);
		const seen: number[] = [];
		await expect(
			(async () => {
				for await (const chunk of stream) seen.push(chunk.length);
			})(),
		).rejects.toThrow(GitError);
		// It had written bytes before it failed: this is the mid-stream case.
		expect(seen.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
		await expect.poll(gitChildren).toEqual([]);
	});

	it("output not the expected length fails the stream", async () => {
		const { stream } = await spawnGitStream(repo, ["cat-file", "blob", good], {
			expected: SIZE + 1,
		});
		await expect(drain(stream)).rejects.toThrow(/expected/);
	});

	it("destroying the stream kills git, even one blocked on a full pipe", async () => {
		const { stream } = await spawnGitStream(repo, ["cat-file", "blob", good]);
		// Nobody reads: git fills the pipes and waits.
		expect(gitChildren().some((c) => c.includes("cat-file blob"))).toBe(true);
		stream.destroy();
		await expect.poll(gitChildren).toEqual([]);
	});
});
