/**
 * The seed corpus's throwaway repository (corpus.json beside it): one
 * history, base → ps1 → ps2, each file a synthetic version of a reported
 * bad diff (CAR-429, CAR-442, CAR-220, CAR-221, CAR-88, CAR-574). Tagged
 * `base`, `ps1` and `ps2`. A file a case reads as a full diff changes in ps2 only.
 * No reviewer's code: CAR-88's Clear/Touch is the owner's, approved for the
 * gallery verbatim (docs/superpowers/specs/2026-11-08-inline-diff-step2-design.md,
 * appendix case 6); the rest is made up in the tickets' shapes.
 *
 *   tsx test/fixtures/score-diff/seed.ts <dir>   (builds it there, for a manual run)
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
	createGitFixture,
	type FixtureCommit,
	type GitFixture,
	testGitEnv,
} from "../../git-fixture";

const text = (lines: string[]) => `${lines.join("\n")}\n`;

// CAR-429: a block PS1 added is nested one level deeper by PS2.
const car429 = {
	base: text([
		"export function run(a: boolean, b: boolean) {",
		"\tstart();",
		"\tdone();",
		"}",
	]),
	ps1: text([
		"export function run(a: boolean, b: boolean) {",
		"\tstart();",
		"\tif (a && b) {",
		"\t\tf();",
		"\t\th();",
		"\t}",
		"\tdone();",
		"}",
	]),
	ps2: text([
		"export function run(a: boolean, b: boolean) {",
		"\tstart();",
		"\tif (a) {",
		"\t\tif (b) {",
		"\t\t\tf();",
		"\t\t\th();",
		"\t\t}",
		"\t}",
		"\tdone();",
		"}",
	]),
};

// CAR-442: a one-token edit next to a blank line and other edits.
const car442 = {
	base: text(["export const config = {};"]),
	ps1: text([
		"export const config = {};",
		"const MAX = 10;",
		"",
		"// old note",
		"const A = new Map([",
		'\t[1, "one"],',
		"]);",
	]),
	// Its blank line holds a tab: a whitespace-only change, so the blank
	// is a removed and an added line (a `~` twin), as in the reported file.
	ps2: text([
		"export const config = {};",
		"const MAX = 50;",
		"\t",
		"// new note",
		"const B = new Set([",
		"\t1,",
		"]);",
	]),
};

// CAR-220: block A leaves its if-branch; the else-branch's look-alike B
// is drawn as what A became.
const car220 = {
	base: text([
		"def ids_for(video, dataset_name, frames, absolute_video_path):",
		"    if frames:",
		"        image_id_to_path = {",
		"            ImageId.from_file_path(",
		"                frame.image_path, dataset_name=dataset_name",
		"            ): frame.image_path",
		"            for frame in frames",
		"        }",
		"    else:",
		"        image_id_to_path = {",
		"            ImageId.from_file_path(",
		"                absolute_video_path, dataset_name=dataset_name",
		"            ): absolute_video_path",
		"        }",
		"    return image_id_to_path",
	]),
	ps2: text([
		"def ids_for(video, dataset_name, frames, absolute_video_path):",
		"    if frames:",
		"        log_frames(frames)",
		"    else:",
		"        frames = [Frame(absolute_video_path)]",
		"    id_to_frame = {",
		"        ImageId.from_file_path(",
		"            frame.image_path, dataset_name=dataset_name",
		"        ): frame",
		"        for frame in frames",
		"    }",
		"    return id_to_frame",
	]),
};

// CAR-221: a line kept whole, text appended and wrapped onto a new line.
const car221 = {
	base: text([
		"def scale(matrix, factor):",
		"    # Scale rows first",
		"    return [row * factor for row in matrix]",
	]),
	ps2: text([
		"def scale(matrix, factor):",
		"    # Scale rows first. Then the columns, which",
		"    # need their own factor",
		"    return [row * factor for row in matrix]",
	]),
};

// CAR-88, the owner's Clear/Touch (appendix case 6, verbatim; old lines
// 12 and 13 end in 8 spaces).
const clearTouch = {
	base: text([
		"func (c *PlanningCache[CacheKey]) Clear(ctx context.Context, key CacheKey, ext string) error {",
		"    name, err := key.FileName()",
		"    if err != nil {",
		"        return err",
		"    }",
		'    cacheFileGz := c.baseDir.Join(fmt.Sprintf("%s.%s.gz", name, ext))',
		"    err = cacheFileGz.RemoveFile(ctx)",
		"    if err != nil && !errors.Is(err, cloudpath.ErrFileDoesNotExist) {",
		"        return err",
		"    }",
		"    // TODO: Remove this logic after the version has been deployed - XMLs are only relevant for 1 day",
		'    cacheFile := c.baseDir.Join(fmt.Sprintf("%s.%s", name, ext))        ',
		"    err = cacheFile.RemoveFile(ctx)        ",
		"    if err != nil && !errors.Is(err, cloudpath.ErrFileDoesNotExist) {",
		"        return err",
		"    }",
		"    return nil",
		"}",
	]),
	ps2: text([
		"func (c *PlanningCache[CacheKey]) GetFingerprint(ctx context.Context, key CacheKey) (string, error) {",
		"    value, err := c.Get(ctx, key, FingerprintExt)",
		"    if err != nil {",
		'        return "", err',
		"    }",
		"    return string(value), nil",
		"}",
		'// SetFingerprint with "" removes the stored one, so a report without a fingerprint is never revalidated.',
		"func (c *PlanningCache[CacheKey]) SetFingerprint(ctx context.Context, key CacheKey, fingerprint string) error {",
		'    if fingerprint == "" {',
		"        return c.Clear(ctx, key, FingerprintExt)",
		"    }",
		"    return c.Put(ctx, key, FingerprintExt, []byte(fingerprint))",
		"}",
		"func (c *PlanningCache[CacheKey]) Touch(ctx context.Context, key CacheKey, ext string) error {",
		"    name, err := key.FileName()",
		"    if err != nil {",
		"        return err",
		"    }",
		'    return c.baseDir.Join(fmt.Sprintf("%s.%s.gz", name, ext)).Touch(ctx)',
		"}",
		"func (c *PlanningCache[CacheKey]) Clear(ctx context.Context, key CacheKey, ext string) error {",
		"    name, err := key.FileName()",
		"    if err != nil {",
		"        return err",
		"    }",
		'    err = c.baseDir.Join(fmt.Sprintf("%s.%s.gz", name, ext)).RemoveFile(ctx)',
		"    if err != nil && !errors.Is(err, cloudpath.ErrFileDoesNotExist) {",
		"        return err",
		"    }",
		"    return nil",
		"}",
	]),
};

// CAR-88's measurement: a callback's body wrapped in
// `void (async () => { … })()`, re-indenting it. Myers keeps each old line
// beside its twin (whitespace-only `~` rows); histogram would not.
const body = [
	"const id = job.id;",
	'log("start", id);',
	"const input = await load(id);",
	"if (!input) {",
	'\tlog("missing", id);',
	"\treturn;",
	"}",
	"const result = transform(input);",
	"await save(id, result);",
	'log("done", id);',
];
const reindent = {
	base: text([
		'import { app, load, log, save, transform } from "./deps";',
		"",
		'app.on("job", async (job) => {',
		...body.map((l) => `\t${l}`),
		"});",
	]),
	ps2: text([
		'import { app, load, log, save, transform } from "./deps";',
		"",
		'app.on("job", (job) => {',
		"\tvoid (async () => {",
		...body.map((l) => `\t\t${l}`),
		"\t})();",
		"});",
	]),
};

// CAR-130's shape (a guard): one comment line re-wrapped into two.
const wrap = {
	base: text([
		"def scale(matrix, factor):",
		"    # Scale each row by the factor, matrix rows first, then the columns.",
		"    return [row * factor for row in matrix]",
	]),
	ps2: text([
		"def scale(matrix, factor):",
		"    # Scale each row by the",
		"    # factor, matrix rows first, then the columns.",
		"    return [row * factor for row in matrix]",
	]),
};

// A file PS1 changed and PS2 put back: only the since view's answer has it.
const reverted = {
	base: text(['export const MODE = "fast";']),
	ps1: text(['export const MODE = "safe";']),
};

// Lines PS1 added and PS2 kept carry their PS1 marks (CAR-195); the line
// PS2 edited is the since view's piece.
const carry = {
	base: text(["export const A = 1;"]),
	ps1: text([
		"export const A = 1;",
		"export const L1 = 1;",
		"export const L2 = 2;",
		"export const L3 = 3;",
	]),
	ps2: text([
		"export const A = 1;",
		"export const L1 = 1;",
		"export const L2 = 2;",
		"export const L3 = 33;",
	]),
};

// CAR-574: PS1 adds a 24-line method; PS2 joins its four-line call into
// one line and puts a raise before it, whose closing paren is the call's,
// a level deeper. With PS1 marked, that paren is a whitespace-only piece
// of the method's whole cluster: its fold counts its own two lines.
const wsFold = {
	base: text([
		"class Store:",
		"    def __init__(self, items):",
		"        self.items = items",
	]),
	ps1: text([
		"class Store:",
		"    def __init__(self, items):",
		"        self.items = items",
		"",
		"    async def move(self, ids, to_time):",
		"        if not ids:",
		"            return 0",
		'        query = {"id": {"$in": ids}}',
		"        found = await self.items.count(query)",
		"        if found == 0:",
		"            return 0",
		'        stamp = {"$set": {"time": to_time}}',
		"        await self.items.update_many(",
		"            query,",
		"            stamp",
		"        )",
		"        moved = await self.items.count(",
		'            {"time": to_time}',
		"        )",
		"        if moved != found:",
		'            raise ValueError("partial move")',
		'        self.log("moved", moved)',
		"        return moved",
		"",
		"    def log(self, *args):",
		"        print(*args)",
		"",
	]),
	get ps2() {
		const lines = this.ps1.split("\n");
		const at = lines.indexOf("        await self.items.update_many(");
		lines.splice(
			at,
			4,
			"        if len(ids) > 100:",
			"            raise ValueError(",
			'                "too many"',
			"            )",
			"        await self.items.update_many(query, stamp)",
		);
		return lines.join("\n");
	},
};

// A binary file the full diff lists without lines.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
const PNG2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 4, 5, 6]);

/** base → ps1 → ps2, tagged so. */
export const SEED_COMMITS: FixtureCommit[] = [
	{
		message: "base",
		files: {
			"car429/run.ts": car429.base,
			"car442/limits.ts": car442.base,
			"car220/ids.py": car220.base,
			"car221/scale.py": car221.base,
			"car88/cache.go": clearTouch.base,
			"car88/handler.ts": reindent.base,
			"car130/wrap.py": wrap.base,
			"revert/mode.ts": reverted.base,
			"carry/list.ts": carry.base,
			"car574/store.py": wsFold.base,
		},
		binary: { "bin/logo.png": PNG },
	},
	{
		message: "ps1",
		files: {
			"car429/run.ts": car429.ps1,
			"car442/limits.ts": car442.ps1,
			"revert/mode.ts": reverted.ps1,
			"carry/list.ts": carry.ps1,
			"car574/store.py": wsFold.ps1,
		},
	},
	{
		message: "ps2",
		files: {
			"car429/run.ts": car429.ps2,
			"car442/limits.ts": car442.ps2,
			"car220/ids.py": car220.ps2,
			"car221/scale.py": car221.ps2,
			"car88/cache.go": clearTouch.ps2,
			"car88/handler.ts": reindent.ps2,
			"car130/wrap.py": wrap.ps2,
			"revert/mode.ts": reverted.base,
			"carry/list.ts": carry.ps2,
			"car574/store.py": wsFold.ps2,
		},
		binary: { "bin/logo.png": PNG2 },
	},
];

/** The seed repository, its commits tagged `base`, `ps1`, `ps2`. */
export function createSeedRepo(): GitFixture {
	const repo = createGitFixture(SEED_COMMITS);
	["base", "ps1", "ps2"].forEach((tag, i) => {
		execFileSync("git", ["tag", tag, repo.shas[i] as string], {
			cwd: repo.path,
			env: testGitEnv(),
		});
	});
	return repo;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const dir = process.argv[2];
	if (!dir) {
		console.error("usage: tsx test/fixtures/score-diff/seed.ts <dir>");
		process.exit(2);
	}
	const repo = createSeedRepo();
	execFileSync("git", ["clone", "--quiet", "--mirror", repo.path, dir], {
		env: testGitEnv(),
	});
	repo.cleanup();
	console.log(dir);
}
