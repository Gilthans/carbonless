// @vitest-environment jsdom
import { Marked } from "marked";
import { describe, expect, it } from "vitest";
import {
	assetIdOf,
	assetImageType,
	assetUrl,
	githubImageBody,
	githubImageTypeOf,
	singleAssetImage,
	syncRefusal,
} from "./githubAssets.js";

const ID = "0a1b2c3d-1111-4222-8333-0123456789ab";
const URL_ = assetUrl(ID);

describe("GitHub user-attachments assets (CAR-623)", () => {
	it("an asset is matched exactly: nothing else is ever taken for one", () => {
		expect(assetIdOf(URL_)).toBe(ID);
		for (const bad of [
			`${URL_}/x`,
			`${URL_}?a=1`,
			`${URL_}#a`,
			` ${URL_}`,
			URL_.replace("https:", "http:"),
			URL_.replace("github.com", "github.com.evil.example"),
			URL_.replace("github.com", "user@github.com"),
			"https://github.com/user-attachments/assets/../../o/r",
			"https://github.com/user-attachments/assets/",
			URL_.toUpperCase(),
			URL_.replace("assets", "files"),
		]) {
			expect(assetIdOf(bad), bad).toBeNull();
		}
	});

	it("a body that is just one image, as Markdown or as GitHub's editor writes it", () => {
		for (const body of [
			`![shot.png](${URL_})`,
			`![](${URL_})\n`,
			`\n![a \\] b](${URL_} "title")\n\n`,
			`<img width="1204" height="800" alt="Image" src="${URL_}" />`,
			`<img src="${URL_}">`,
		]) {
			expect(singleAssetImage(body), body).toBe(ID);
		}
	});

	it("anything else is not: more text, two images, another host, a second src", () => {
		for (const body of [
			"",
			`![a](${URL_})\nand a caption`,
			`Before: ![a](${URL_})`,
			`![a](${URL_}) ![b](${URL_})`,
			`[a](${URL_})`,
			"![a](https://example.com/x.png)",
			`![a](${URL_}evil)`,
			`<img src="${URL_}" src="https://example.com/x.png">`,
			`<img src="https://example.com/x.png" data-src="${URL_}">`,
			`<img src="${URL_}"><script>x</script>`,
			`<img onerror="a>b" src="${URL_}">`,
		]) {
			expect(singleAssetImage(body), body).toBeNull();
		}
	});

	it("a pushed body's alt text reads back as the name, whatever Markdown it looks like", () => {
		const marked = new Marked({ gfm: true, async: false });
		for (const name of [
			"shot.png",
			"_before_ and _after_.png",
			"a] (x) [b.png",
			"**bold** `code` <b>.png",
		]) {
			const body = githubImageBody(name, ID);
			const html = marked.parse(body) as string;
			const doc = new DOMParser().parseFromString(html, "text/html");
			const images = doc.querySelectorAll("img");
			expect(images, body).toHaveLength(1);
			expect(images[0]?.getAttribute("alt"), body).toBe(name);
			expect(images[0]?.getAttribute("src"), body).toBe(URL_);
			expect(singleAssetImage(body), body).toBe(ID);
		}
	});

	it("GitHub takes PNG, JPEG, GIF, WebP and SVG; the rest is refused with why", () => {
		for (const name of ["a.png", "a.JPG", "a.jpeg", "a.gif", "a.webp", "a.svg"])
			expect(githubImageTypeOf(name), name).not.toBeNull();
		for (const name of ["a.avif", "a.bmp", "a.ico", "a.md", "png", ".png"])
			expect(githubImageTypeOf(name), name).toBeNull();
		expect(syncRefusal("text/markdown")).toBeNull();
		expect(syncRefusal("image/png")).toBeNull();
		expect(syncRefusal("image/avif")).toBe(
			"GitHub takes PNG, JPEG, GIF, WebP and SVG images only",
		);
		expect(syncRefusal("application/json")).toBe(
			"Only Markdown and images sync to GitHub",
		);
	});

	it("an asset is served as an image only when its bytes are one", () => {
		const bytes = (s: string) => new TextEncoder().encode(s);
		const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0]);
		expect(assetImageType(png)).toBe("image/png");
		for (const svg of [
			"<svg xmlns='http://www.w3.org/2000/svg'/>",
			// An internal subset (Illustrator's), its `>`s inside the doctype.
			'<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n\t<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">\n\t<!ENTITY b "]">\n] >\n<svg>',
			'\uFEFF<?xml version="1.0"?>\n<!-- a --> <!-- <b> -->\n<!DOCTYPE svg>\n<svg>',
		]) {
			expect(assetImageType(bytes(svg)), svg).toBe("image/svg+xml");
		}
		for (const other of [
			"<!DOCTYPE html><html><svg></svg></html>",
			"<html>",
			"<!-- <svg> -->",
			"<!-- <svg>",
			"<svgx>",
			'<!DOCTYPE svg [ <!ENTITY a "<svg>">',
			"hello",
			`${"<!---->".repeat(5000)}x`,
		]) {
			expect(assetImageType(bytes(other)), other.slice(0, 40)).toBeNull();
		}
	});
});
