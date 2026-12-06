// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
	failedImageWhy,
	type ImageFile,
	imageChange,
	imageResolver,
	remoteImageUrl,
	repoPathOf,
} from "./images";

const files: ImageFile[] = [
	{
		index: 0,
		path: "docs/README.md",
		status: "modified",
		binary: false,
		submodule: false,
	},
	{
		index: 3,
		path: "docs/img/a.png",
		status: "modified",
		binary: true,
		submodule: false,
	},
	{
		index: 4,
		path: "logo.png",
		status: "added",
		binary: true,
		submodule: false,
	},
	{
		index: 5,
		path: "docs/notes.txt",
		status: "modified",
		binary: false,
		submodule: false,
	},
	{
		index: 6,
		path: "big.png",
		status: "modified",
		binary: false,
		submodule: false,
		lfs: true,
	},
];

describe("repoPathOf", () => {
	it.each([
		["img/a.png", "docs/img/a.png"],
		["./img/a.png", "docs/img/a.png"],
		["../logo.png", "logo.png"],
		["/logo.png", "logo.png"],
		["img//a.png", "docs/img/a.png"],
		["/.//evil.example/p.png", "evil.example/p.png"],
	])("%s → %s", (src, path) => {
		expect(repoPathOf(src, "docs/README.md")).toBe(path);
	});

	it("refuses a path climbing above the repo root", () => {
		expect(repoPathOf("../../../x.png", "docs/README.md")).toBeNull();
		expect(repoPathOf("/../x.png", "docs/README.md")).toBeNull();
		expect(repoPathOf("..", "README.md")).toBeNull();
	});
});

describe("imageResolver", () => {
	const resolve = (src: string, side: "old" | "new" = "new", from?: number) =>
		imageResolver({
			mdPath: "docs/README.md",
			files,
			revision: "r1",
			side,
			from,
		})(src);

	it("a changed image of the review loads through the blob route, by index, never by its path", () => {
		const url = resolve("img/a.png") as string;
		expect(url).toMatch(/\/api\/files\/3\/blob\?/);
		expect(url).toContain("side=new");
		expect(url).not.toContain("a.png");
		expect(resolve("img/a.png", "old", 2)).toContain("from=2");
	});

	it("an image the PR didn't change loads through the tree route by its repo path, at the head (CAR-268)", () => {
		for (const side of ["new", "old"] as const) {
			const url = resolve("img/other.png", side) as string;
			expect(url.startsWith("/api/tree/blob?"), side).toBe(true);
			const query = new URL(url, "http://x").searchParams;
			expect(query.get("path")).toBe("docs/img/other.png");
			expect(query.get("revision")).toBe("r1");
			// The full diff's old side is the head's too: unchanged.
			expect(query.has("from")).toBe(false);
		}
		// A host-looking path is a path, a query value: never a URL's host.
		const odd = resolve("/.//evil.example/p.png") as string;
		expect(odd.startsWith("/api/tree/blob?")).toBe(true);
		expect(new URL(odd, "http://x").searchParams.get("path")).toBe(
			"evil.example/p.png",
		);
		// A path that would break out of the query is encoded.
		const amp = resolve("a&revision=x#y.png") as string;
		const ampQuery = new URL(amp, "http://x").searchParams;
		expect(ampQuery.get("revision")).toBe("r1");
		expect(ampQuery.get("path")).toBe("docs/a&revision=x#y.png");
	});

	it("the since view: the new side at the head, the old side at the compared patch set's head", () => {
		const fresh = new URL(
			resolve("img/other.png", "new", 2) as string,
			"http://x",
		);
		expect(fresh.searchParams.has("from")).toBe(false);
		const old = new URL(
			resolve("img/other.png", "old", 2) as string,
			"http://x",
		);
		expect(old.searchParams.get("from")).toBe("2");
	});

	it("anything else is a placeholder: not an image, LFS, above the root, a side the file lacks", () => {
		expect(resolve("notes.txt")).toBeNull();
		expect(resolve("img/other")).toBeNull();
		expect(resolve("/big.png")).toBeNull();
		expect(resolve("../../../x.png")).toBeNull();
		expect(resolve("../logo.png", "old")).toBeNull();
		expect(resolve("../logo.png", "new")).toMatch(/files\/4\/blob/);
		expect(resolve("img/a.png?x=1")).toBeNull();
	});

	it("the since view's old side is the compared patch set's: an image the base lacks loads from it", () => {
		// logo.png is added against the base: no old side in the full diff.
		expect(resolve("../logo.png", "old")).toBeNull();
		const url = resolve("../logo.png", "old", 1) as string;
		expect(url).toMatch(/files\/4\/blob/);
		expect(url).toContain("side=old");
		expect(url).toContain("from=1");
	});
});

describe("renames (CAR-268 review)", () => {
	const renamed: ImageFile[] = [
		{
			index: 1,
			path: "guide/README.md",
			oldPath: "docs/README.md",
			status: "renamed",
			binary: false,
			submodule: false,
		},
		{
			index: 2,
			path: "docs/img/b.png",
			oldPath: "docs/img/a.png",
			status: "renamed",
			binary: true,
			submodule: false,
		},
	];
	const at = (side: "old" | "new", from?: number) =>
		imageResolver({
			mdPath: "guide/README.md",
			mdOldPath: "docs/README.md",
			files: renamed,
			revision: "r1",
			side,
			...(from === undefined ? {} : { from }),
		});

	it("the full diff's old side resolves against the moved file's old path, and finds a renamed image by its old path", () => {
		// The base's docs/README.md wrote img/a.png: the renamed file's old side.
		const old = at("old")("img/a.png") as string;
		expect(old).toMatch(/\/files\/2\/blob\?/);
		expect(old).toContain("side=old");
		// An image the PR didn't move: by its old directory, at the head.
		const still = new URL(at("old")("img/c.png") as string, "http://x");
		expect(still.searchParams.get("path")).toBe("docs/img/c.png");
		// The new side goes by the head's paths.
		expect(at("new")("../docs/img/b.png")).toMatch(/\/files\/2\/blob\?/);
		const fresh = new URL(at("new")("img/c.png") as string, "http://x");
		expect(fresh.searchParams.get("path")).toBe("guide/img/c.png");
	});

	it("the since view's old side resolves against the file's path at the compared patch set; images by the head's paths, else at that patch set's head", () => {
		// The since hunks' oldPath: the file was docs/README.md at PS1.
		expect(at("old", 1)("img/b.png")).toMatch(/\/files\/2\/blob\?/);
		// Renamed after PS1: its PS1 name, read at PS1's head.
		const gone = new URL(at("old", 1)("img/a.png") as string, "http://x");
		expect(gone.pathname).toBe("/api/tree/blob");
		expect(gone.searchParams.get("path")).toBe("docs/img/a.png");
		expect(gone.searchParams.get("from")).toBe("1");
		// Not moved since PS1 (no oldPath): the head's path.
		const still = imageResolver({
			mdPath: "guide/README.md",
			files: renamed,
			revision: "r1",
			side: "old",
			from: 1,
		})("img/c.png") as string;
		expect(new URL(still, "http://x").searchParams.get("path")).toBe(
			"guide/img/c.png",
		);
	});

	it("the change control finds a renamed image on either side", () => {
		const where = (side: "old" | "new") => ({
			mdPath: "guide/README.md",
			mdOldPath: "docs/README.md",
			files: renamed,
			side,
		});
		expect(imageChange(where("old"))("img/a.png")).toBe(2);
		expect(imageChange(where("new"))("../docs/img/b.png")).toBe(2);
		expect(imageChange(where("new"))("img/a.png")).toBeNull();
	});
});

describe("imageChange", () => {
	const change = imageChange({
		mdPath: "docs/README.md",
		side: "new",
		files: [
			...files,
			{
				index: 7,
				path: "moved.png",
				status: "renamed",
				binary: true,
				submodule: false,
				sameBlob: true,
			},
		],
	});

	it("a changed image of the review: its index", () => {
		expect(change("img/a.png")).toBe(3);
		expect(change("../logo.png")).toBe(4);
	});

	it("none for an image the PR didn't change, the same bytes, LFS, not an image, above the root", () => {
		expect(change("img/other.png")).toBeNull();
		expect(change("/moved.png")).toBeNull();
		expect(change("/big.png")).toBeNull();
		expect(change("notes.txt")).toBeNull();
		expect(change("../../x.png")).toBeNull();
	});
});

describe("failedImageWhy", () => {
	it("an old side in the since view, either route: not at this patch set", () => {
		expect(
			failedImageWhy("/api/tree/blob?revision=r&path=a.png&from=1", 1),
		).toBe("Not at this patch set");
		expect(
			failedImageWhy("/api/r/x/files/3/blob?revision=r&side=old&from=1", 1),
		).toBe("Not at this patch set");
		expect(failedImageWhy("/api/tree/blob?revision=r&path=a.png", 1)).toBe(
			"Not loaded",
		);
		expect(
			failedImageWhy("/api/tree/blob?revision=r&path=a.png&from=1", undefined),
		).toBe("Not loaded");
		expect(failedImageWhy("https://x.example/api/tree/blob?from=1", 1)).toBe(
			"Not loaded",
		);
	});
});

describe("remoteImageUrl", () => {
	it("only http(s)", () => {
		expect(remoteImageUrl("https://x.example/a.png")).toBe(
			"https://x.example/a.png",
		);
		expect(remoteImageUrl("http://x.example/a.png")).toBe(
			"http://x.example/a.png",
		);
		for (const bad of [
			"javascript:alert(1)",
			" javascript:alert(1)",
			"data:image/png;base64,AA",
			"//x.example/a.png",
			"a.png",
			"",
			null,
			"vbscript:x",
			"file:///etc/passwd",
		]) {
			expect(remoteImageUrl(bad)).toBeNull();
		}
	});
});
