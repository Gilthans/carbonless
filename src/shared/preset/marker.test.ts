import { describe, expect, it } from "vitest";
import { parsePresetMarker, presetAllowed } from "./marker.js";

describe("parsePresetMarker", () => {
	it("reads the first marker only", () => {
		expect(
			parsePresetMarker(
				"x\n<!-- crb-preset: crb-preset/a-1 -->\n<!-- crb-preset: crb-preset/b -->",
			),
		).toEqual({ name: "crb-preset/a-1" });
	});
	it("is null without a marker", () => {
		expect(parsePresetMarker("plain")).toBeNull();
		expect(parsePresetMarker(null)).toBeNull();
		expect(parsePresetMarker(undefined)).toBeNull();
	});
	it.each([
		"crb-preset/../x",
		"crb-preset/A",
		"crb-preset/-a",
		"refs/heads/x",
		"crb-preset/a b",
		`crb-preset/${"a".repeat(64)}`,
		"crb-preset/a;rm -rf",
		"crb-preset/a\u0000",
		"",
	])("marks %j invalid, never a name", (n) =>
		expect(parsePresetMarker(`<!-- crb-preset: ${n} -->`)).toEqual({
			invalid: true,
		}),
	);
});

describe("presetAllowed", () => {
	it("allows the playgrounds case-insensitively and config repos only", () => {
		expect(presetAllowed("Gilthans", "Carbonless-Gallery", [])).toBe(true);
		expect(presetAllowed("gilthans", "carbonless-scratch", [])).toBe(true);
		expect(presetAllowed("acme", "widget", [])).toBe(false);
		expect(presetAllowed("Acme", "Widget", ["acme/widget"])).toBe(true);
		expect(presetAllowed("acme", "widget2", ["acme/widget"])).toBe(false);
	});
});

describe("the marker's bound (S10)", () => {
	it("a marker over 200 characters is no marker; a body of unclosed ones reads fast as none", () => {
		expect(
			parsePresetMarker(`<!-- crb-preset: crb-preset/a${" ".repeat(200)} -->`),
		).toBeNull();
		expect(parsePresetMarker("<!--crb-preset:".repeat(4000))).toBeNull();
	});
});
