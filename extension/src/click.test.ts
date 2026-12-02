import { describe, expect, it } from "vitest";
import { clickTarget } from "./click";

const crb = { origin: "https://box.example:4747", key: "K" };

describe("clickTarget", () => {
	it("opens the setup page when not connected", () => {
		expect(
			clickTarget("https://github.com/acme/widget/pull/7", undefined),
		).toEqual({ kind: "setup" });
		expect(clickTarget(undefined, undefined)).toEqual({ kind: "setup" });
	});

	it("opens the PR in crb from a PR page", () => {
		expect(
			clickTarget("https://github.com/acme/widget/pull/7/files#diff-1", crb),
		).toEqual({
			kind: "open",
			url: "https://box.example:4747/pr/acme/widget/7?key=K",
		});
	});

	it("URL-encodes the key", () => {
		expect(
			clickTarget("https://github.com/acme/widget/pull/7", {
				origin: crb.origin,
				key: "a+b/c=&d e",
			}),
		).toEqual({
			kind: "open",
			url: "https://box.example:4747/pr/acme/widget/7?key=a%2Bb%2Fc%3D%26d%20e",
		});
	});

	it("opens crb home from any other page", () => {
		expect(clickTarget("https://github.com/acme/widget/pulls", crb)).toEqual({
			kind: "open",
			url: "https://box.example:4747/?key=K",
		});
		expect(clickTarget("https://example.com/", crb)).toEqual({
			kind: "open",
			url: "https://box.example:4747/?key=K",
		});
	});

	it("opens crb home when the tab's URL is unknown (chrome:// pages)", () => {
		expect(clickTarget(undefined, crb)).toEqual({
			kind: "open",
			url: "https://box.example:4747/?key=K",
		});
	});

	// RF1: crb without a key (loopback).
	it("adds no ?key= when crb has no key", () => {
		const keyless = { origin: "http://127.0.0.1:4747", key: null };
		expect(
			clickTarget("https://github.com/acme/widget/pull/7", keyless),
		).toEqual({ kind: "open", url: "http://127.0.0.1:4747/pr/acme/widget/7" });
		expect(clickTarget(undefined, keyless)).toEqual({
			kind: "open",
			url: "http://127.0.0.1:4747/",
		});
	});
});
