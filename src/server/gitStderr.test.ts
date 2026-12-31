import { describe, expect, it } from "vitest";
import {
	firstErrorLine,
	isProgressLine,
	receivedBytes,
	StderrReader,
} from "./gitStderr";

describe("a git's stderr (CAR-447)", () => {
	it("tells progress (its own, the remote's, the ref summary) from messages", () => {
		for (const line of [
			"remote: Enumerating objects: 9, done.",
			"remote: Counting objects: 100% (9/9), done.",
			"remote: Total 9 (delta 1), reused 0 (delta 0), pack-reused 0 (from 0)",
			"Receiving objects: 100% (161/161), 3.44 MiB | 50.33 MiB/s, done.",
			"Resolving deltas: 100% (1/1), done.",
			"From github.com:acme/widget",
			" * [new branch]      main       -> origin/main",
			" + 1234567...89abcde main -> origin/main  (forced update)",
		]) {
			expect(isProgressLine(line, "\n"), line).toBe(true);
		}
		for (const line of [
			"fatal: couldn't find remote ref refs/heads/gone",
			"error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly",
			"warning: ignoring --negotiation-tip=x because it does not match any refs",
			" ! [rejected]        main       -> origin/main  (non-fast-forward)",
			"Cloning into bare repository 'x'...",
		]) {
			expect(isProgressLine(line, "\n"), line).toBe(false);
		}
		expect(isProgressLine("anything at all", "\r")).toBe(true);
	});

	it("reads the bytes received from a Receiving objects update", () => {
		expect(
			receivedBytes(
				"Receiving objects:  45% (450/1000), 1.50 MiB | 600.00 KiB/s",
			),
		).toBe(1572864);
		expect(
			receivedBytes("Receiving objects:  10% (1/10), 512 bytes | 1 byte/s"),
		).toBe(512);
		expect(receivedBytes("Receiving objects:  10% (1/10)")).toBeNull();
		expect(
			receivedBytes("remote: Counting objects: 100% (9/9), done."),
		).toBeNull();
	});

	it("keeps its messages and counts its progress, a line split across chunks too", () => {
		const r = new StderrReader();
		expect(r.push("remote: Enumerating objects: 9, done.\nReceiving obj")).toBe(
			true,
		);
		// Its `\r` waits for the next chunk (a CRLF may be cut in two).
		expect(r.push("ects:  50% (1/2), 2.00 KiB | 1.00 KiB/s\r")).toBe(false);
		expect(
			r.push("Receiving objects: 100% (2/2), 4.00 KiB | 1.00 KiB/s, done.\n"),
		).toBe(true);
		expect(
			r.push("fatal: the remote end hung up unexpectedly\nerror: last"),
		).toBe(false);
		expect(r.updates).toBe(3);
		expect(r.bytes).toBe(4096);
		expect(r.text()).toBe(
			"fatal: the remote end hung up unexpectedly\nerror: last",
		);
	});

	it("names the first fatal or error line, else the first message", () => {
		expect(
			firstErrorLine(
				"remote: Total 3\nwarning: something\nfatal: couldn't find remote ref refs/pull/1/head\nfatal: later\n",
			),
		).toBe("fatal: couldn't find remote ref refs/pull/1/head");
		expect(
			firstErrorLine(
				"Receiving objects: 1% (1/100)\rssh: connect to host x port 22: Timed out\n",
			),
		).toBe("ssh: connect to host x port 22: Timed out");
		expect(firstErrorLine("Receiving objects: 1% (1/100)\r")).toBeUndefined();
	});

	it("never carries a credential (scrub.ts): a URL's user and password, query, GitHub's tokens, a header", () => {
		const said = firstErrorLine(
			[
				"fatal: unable to access 'https://x-access-token:ghs_abcDEF123456@github.com/acme/widget.git/?token=s3cret#frag': The requested URL returned error: 401 ghp_0123456789abcdef bearer abcdefgh12345678 user:hunter22@host.example github_pat_11AAAA_bbbb \u001b[31mred password=pw1",
			].join("\n"),
		);
		// scrub.ts's errorLine (CAR-548) does the removing: the URL keeps
		// its host and path, the rest says [removed].
		expect(said).toMatch(
			/^fatal: unable to access 'https:\/\/(\[removed\]@)?github\.com\/acme\/widget\.git\/': The requested URL returned error: 401 /,
		);
		expect(said).toContain("[removed]");
		for (const secret of [
			"ghs_abc",
			"s3cret",
			"ghp_0123",
			"abcdefgh12345678",
			"hunter22",
			"github_pat_11",
			"pw1",
			"\u001b",
		]) {
			expect(said).not.toContain(secret);
		}
	});

	it("keeps a message line whose CRLF is split across two chunks", () => {
		const r = new StderrReader();
		r.push("fatal: Authentication failed\r");
		r.push("\nmore\n");
		expect(r.text()).toBe("fatal: Authentication failed\r\nmore\n");
		expect(r.updates).toBe(0);
		// A progress line git rewrites in place still counts once its next
		// chunk comes, and at the end.
		const p = new StderrReader();
		p.push("Receiving objects:  50% (1/2), 2.00 KiB | 1.00 KiB/s\r");
		expect(p.text()).toBe("");
		p.push("Receiving objects: 100% (2/2), 4.00 KiB | 1.00 KiB/s\r");
		expect(p.updates).toBe(1);
		expect(p.bytes).toBe(2048);
	});

	it("says when the transfer is done", () => {
		const r = new StderrReader();
		r.push("Receiving objects: 100% (161/161), 3.44 MiB | 50.33 MiB/s\r");
		expect(r.transferDone).toBe(false);
		r.push(
			"Receiving objects: 100% (161/161), 3.44 MiB | 50.33 MiB/s, done.\n",
		);
		expect(r.transferDone).toBe(true);
		const d = new StderrReader();
		d.push("Resolving deltas: 100% (1/1), done.\n");
		expect(d.transferDone).toBe(true);
		const no = new StderrReader();
		no.push("remote: Counting objects: 100% (9/9), done.\n");
		expect(no.transferDone).toBe(false);
	});

	it("counts the objects received and the refs changed; a fetch that brought nothing has 0 of each (CAR-597)", () => {
		const r = new StderrReader();
		r.push(
			[
				"remote: Enumerating objects: 10, done.        ",
				"remote: Counting objects: 100% (10/10), done.        ",
				"remote: Total 9 (delta 1), reused 0 (delta 0), pack-reused 0 (from 0)        ",
				"Unpacking objects: 100% (9/9), 1.20 KiB | 600.00 KiB/s, done.",
				"From https://github.com/acme/widget",
				"   8bfb7da..edbfedb  main       -> origin/main",
				" + 1111111...2222222 dev        -> origin/dev  (forced update)",
				" * [new branch]      feat       -> origin/feat",
				" * branch            refs/pull/7/head -> FETCH_HEAD",
				" = [up to date]      old        -> origin/old",
				"",
			].join("\n"),
		);
		expect(r.objects).toBe(9);
		expect(r.refs).toBe(3);
		expect(r.text()).toBe("");
		const none = new StderrReader();
		none.push("");
		expect([none.objects, none.refs]).toEqual([0, 0]);
		// The local side's count when the remote's isn't there.
		const local = new StderrReader();
		local.push(
			"Receiving objects: 100% (161/161), 3.44 MiB | 50.33 MiB/s, done.\n",
		);
		expect(local.objects).toBe(161);
	});
});
