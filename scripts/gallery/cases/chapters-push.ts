import { defineCase, code as src } from "../case";

/**
 * CAR-540: chapters after a push. The viewer's own agent splits PS1 (a
 * split is private, so the case stores none: CAR-541), then PS2 arrives.
 * Its new lines either sit between kept lines of one chapter (a line in
 * `bucket.ts`, one in `middleware.ts`: they join that chapter) or don't (a
 * new file, a test block after a file's last kept line, a config block
 * rewritten whole: they wait in Unplaced).
 *
 * Built in two runs, because the split has to come between them:
 * `pnpm gallery-case chapters-push --upto 1 --reuse-pr` puts the PR back
 * on PS1 (the first build: `--upto 1`), the viewer splits it, then
 * `pnpm gallery-case chapters-push --reuse-pr` pushes PS2 (a plain push:
 * the commits are the same SHAs every build).
 */

const config = (limits: string) => src`
export interface Config {
  port: number;
  databaseUrl: string;
  logLevel: "debug" | "info" | "warn";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 8080),
    databaseUrl: env.DATABASE_URL ?? "postgres://localhost/shelf",
    logLevel: (env.LOG_LEVEL as Config["logLevel"]) ?? "info",
${limits}  };
}
`;

const CONFIG_PS1 = src`
    rateLimit: {
      capacity: Number(env.RATE_LIMIT_CAPACITY ?? 60),
      refillPerSecond: Number(env.RATE_LIMIT_REFILL ?? 1),
      trustProxy: env.TRUST_PROXY === "1",
    },
`;

// Rewritten in PS2: of PS1's block only the closing `},` survives (kept,
// in its chapter); every other line is new and waits in Unplaced.
const CONFIG_PS2 = src`
    limits: {
      burst: Number(env.LIMIT_BURST ?? 120),
      perMinute: Number(env.LIMIT_PER_MINUTE ?? 60),
      behindProxy: env.BEHIND_PROXY === "true",
      redisUrl: env.LIMIT_REDIS_URL ?? null,
    },
`;

const MIDDLEWARE_BASE = src`
import type { NextFunction, Request, Response } from "express";
import { logger } from "../log";

export function requestId(req: Request, res: Response, next: NextFunction) {
  const id = req.header("x-request-id") ?? crypto.randomUUID();
  res.setHeader("x-request-id", id);
  next();
}

export function accessLog(req: Request, res: Response, next: NextFunction) {
  const started = Date.now();
  res.on("finish", () => {
    logger.info("request", {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: Date.now() - started,
    });
  });
  next();
}
`;

const middleware = (retryAfter: boolean) =>
	MIDDLEWARE_BASE.replace(
		'import { logger } from "../log";\n',
		'import { logger } from "../log";\nimport { TokenBucket } from "../limit/bucket";\nimport { clientKey } from "../limit/keys";\n',
	) +
	src`

export function rateLimit(options: {
  capacity: number;
  refillPerSecond: number;
  trustProxy: boolean;
}) {
  const buckets = new Map<string, TokenBucket>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = clientKey(req, options.trustProxy);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = new TokenBucket(options.capacity, options.refillPerSecond);
      buckets.set(key, bucket);
    }
    if (bucket.take()) {
      next();
      return;
    }
    res.status(429);
${retryAfter ? RETRY_AFTER : ""}    res.json({ error: "too many requests" });
  };
}
`;

const RETRY_AFTER =
	'    res.setHeader("retry-after", String(bucket.secondsUntil(1)));\n';

const SERVER = src`
import express from "express";
import { loadConfig } from "./config";
import { accessLog, requestId } from "./api/middleware";
import { routes } from "./api/routes";

const config = loadConfig();
const app = express();
app.use(requestId);
app.use(accessLog);
app.use("/api", routes);
app.listen(config.port);
`;

// PS2's use of the rewritten config: new lines after the file's last kept
// line, so they wait in Unplaced too.
const SERVER_LIMITS_PS2 = src`
app.use(
  "/api",
  rateLimit({
    capacity: config.limits.burst,
    refillPerSecond: config.limits.perMinute / 60,
    trustProxy: config.limits.behindProxy,
  }),
);
app.use("/api", routes);
`;

const ROUTES = src`
import { Router } from "express";
import { listBooks, findBook } from "./books";

export const routes = Router();

routes.get("/books", async (_req, res) => {
  res.json(await listBooks());
});

routes.get("/books/:id", async (req, res) => {
  const book = await findBook(req.params.id);
  if (!book) {
    res.status(404).json({ error: "no such book" });
    return;
  }
  res.json(book);
});
`;

const bucket = (guard: boolean) =>
	src`
/**
 * A token bucket: holds up to \`capacity\` tokens and gains
 * \`refillPerSecond\` of them every second. Each request takes one.
 */
export class TokenBucket {
  private tokens: number;
  private updated: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.updated = now();
  }

  /** Takes \`cost\` tokens if there are enough; false (and takes none) if not. */
  take(cost = 1): boolean {
${guard ? "    if (cost <= 0) return true;\n" : ""}    this.refill();
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }

  /** Seconds until \`cost\` tokens are there (0: now). */
  secondsUntil(cost = 1): number {
    this.refill();
    const missing = cost - this.tokens;
    if (missing <= 0) return 0;
    return Math.ceil(missing / this.refillPerSecond);
  }

  private refill() {
    const at = this.now();
    const gained = ((at - this.updated) / 1000) * this.refillPerSecond;
    this.tokens = Math.min(this.capacity, this.tokens + gained);
    this.updated = at;
  }
}
`;

const BUCKET_TEST = src`
import { describe, expect, it } from "vitest";
import { TokenBucket } from "./bucket";

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("TokenBucket", () => {
  it("starts full", () => {
    const c = clock();
    const b = new TokenBucket(3, 1, c.now);
    expect([b.take(), b.take(), b.take(), b.take()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it("refills over time, never past its capacity", () => {
    const c = clock();
    const b = new TokenBucket(2, 1, c.now);
    b.take();
    b.take();
    c.advance(10_000);
    expect([b.take(), b.take(), b.take()]).toEqual([true, true, false]);
  });

  it("says how long until a token is back", () => {
    const c = clock();
    const b = new TokenBucket(1, 0.5, c.now);
    b.take();
    expect(b.secondsUntil()).toBe(2);
    c.advance(1_000);
    expect(b.secondsUntil()).toBe(1);
  });
});
`;

// Appended after the file's last line in PS2: after the last kept line,
// so nothing kept follows it and it waits in Unplaced.
const BUCKET_TEST_PS2 = src`

describe("TokenBucket costs", () => {
  it("takes a larger cost only when there is room for all of it", () => {
    const c = clock();
    const b = new TokenBucket(5, 1, c.now);
    expect(b.take(4)).toBe(true);
    expect(b.take(2)).toBe(false);
    expect(b.take(1)).toBe(true);
  });

  it("lets a zero cost through even when empty", () => {
    const c = clock();
    const b = new TokenBucket(1, 1, c.now);
    b.take();
    expect(b.take(0)).toBe(true);
  });
});
`;

const KEYS = src`
import type { Request } from "express";

/**
 * Who a request counts against: the API key when there is one, else the
 * client's address. Behind a proxy the address is the first one in
 * x-forwarded-for, which only a trusted proxy may set.
 */
export function clientKey(req: Request, trustProxy: boolean): string {
  const apiKey = req.header("x-api-key");
  if (apiKey) return "key:" + apiKey;
  if (trustProxy) {
    const forwarded = req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return "ip:" + forwarded;
  }
  return "ip:" + (req.socket.remoteAddress ?? "unknown");
}
`;

const DOCS = src`
# Rate limits

Every client gets a bucket of requests that refills over time. A client
is its API key (\`x-api-key\`), else its address.

| Setting | Default | What it does |
| --- | --- | --- |
| \`RATE_LIMIT_CAPACITY\` | 60 | Requests a client can make at once |
| \`RATE_LIMIT_REFILL\` | 1 | Requests a client gets back per second |
| \`TRUST_PROXY\` | off | Read the address from \`x-forwarded-for\` |

A request over the limit gets \`429 Too Many Requests\` and is not
handled. Buckets live in the server's memory, so each instance counts on
its own.
`;

// A new file in PS2: nothing of it was split, so all of it waits in Unplaced.
const STORE = src`
import { createClient, type RedisClientType } from "redis";

/**
 * Where buckets live when several instances share one limit. The memory
 * store is the default; the Redis store keeps a bucket's tokens and its
 * last refill under one key, so every instance sees the same count.
 */
export interface BucketStore {
  load(key: string): Promise<{ tokens: number; updated: number } | null>;
  save(key: string, state: { tokens: number; updated: number }): Promise<void>;
}

export class MemoryStore implements BucketStore {
  private readonly states = new Map<string, { tokens: number; updated: number }>();

  async load(key: string) {
    return this.states.get(key) ?? null;
  }

  async save(key: string, state: { tokens: number; updated: number }) {
    this.states.set(key, state);
  }
}

export class RedisStore implements BucketStore {
  private readonly client: RedisClientType;

  constructor(url: string, private readonly ttlSeconds = 3600) {
    this.client = createClient({ url });
  }

  async load(key: string) {
    const raw = await this.client.get("bucket:" + key);
    return raw ? (JSON.parse(raw) as { tokens: number; updated: number }) : null;
  }

  async save(key: string, state: { tokens: number; updated: number }) {
    await this.client.set("bucket:" + key, JSON.stringify(state), {
      EX: this.ttlSeconds,
    });
  }
}
`;

const PACKAGE = src`
{
  "name": "shelf-api",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "tsx src/server.ts",
    "test": "vitest run"
  },
  "dependencies": {
    "express": "^4.21.0"
  },
  "devDependencies": {
    "tsx": "^4.19.0",
    "typescript": "^5.6.0",
    "vitest": "^2.1.0"
  }
}
`;

const BODY = `**Chapters after a push: lines a push left alone keep their chapter; new lines join one only between its own lines, else they wait in Unplaced.**

| Push | What it does |
| --- | --- |
| PS1 \`{ps1}\` | Rate limits the API per client: a token bucket (\`src/limit/bucket.ts\`) and its tests, a client key, the middleware, a config block, a docs page. |
| PS2, pushed after you split | A guard line inside \`TokenBucket.take\`, a \`retry-after\` line inside the middleware's 429 branch, a new Redis store (\`src/limit/store.ts\`), a new test block at the end of \`bucket.test.ts\`, the config block rewritten (and its use in \`server.ts\`), \`redis\` in \`package.json\`. |

The split is yours: crb keeps it private, so this PR carries none. Your agent makes it on PS1, then the second push lands. While the PR has one commit, PS2 hasn't been pushed yet.

**What to do**

1. Open the PR while it has one commit. Overview → **Split into chapters**, send "Split this PR into chapters." as it stands, and wait until the strip shows the chapters with no Unplaced.
2. PS2 is pushed (by the gallery's owner: \`pnpm gallery-case chapters-push --reuse-pr\` in carbonless). View the new head. The banner then offers **Reset to preset**, since the preset moved with the push: don't press it, it starts a new review without your split.
3. Unplaced → **Place them** ("Place the unplaced lines into chapters.") to have your agent place what's left.

**What to look at after the push**

| Where | What you should see |
| --- | --- |
| \`bucket.ts\` | \`if (cost <= 0) return true;\` sits between kept lines of one chapter: it joins that chapter. |
| \`middleware.ts\` | The \`retry-after\` line sits between kept lines of the 429 branch: it joins the middleware's chapter. (Unless that chapter is in the closed view: a line that came later never joins one.) |
| \`store.ts\` | A new file: all of it is in **Unplaced**. |
| \`bucket.test.ts\` | The new \`describe\` block comes after the file's last kept line: **Unplaced**; the file is cut between its chapter and Unplaced. |
| \`config.ts\`, \`server.ts\`, \`package.json\` | The rewritten config block, its use and the new dependency: **Unplaced**. Only the block's closing \`},\`, which the push left alone, keeps its chapter. |
| The strip | **Unplaced** with its line count: 75 in the full diff, 80 in the since view (which also counts the PS1 lines the push replaced), with a split that placed all of PS1 and the middleware's chapter not in the closed view, in the warning colour. A chapter with a new line loses its tick until it's read. All still shows every line and counts the same. |
| Since view (PS1 → PS2) | Each since unit carries its chapter's chip, or "Unplaced". |
| After Place them | Unplaced empties as the agent places the lines; nothing it does marks a line. |

To walk it again, the owner puts the PR back on PS1 with \`pnpm gallery-case chapters-push --upto 1 --reuse-pr\`.

Built with \`pnpm gallery-case chapters-push\` (carbonless, \`scripts/gallery/cases/chapters-push.ts\`).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`;

export default defineCase({
	name: "chapters-push",
	title:
		"chapters-push: a push after the split, new lines join a chapter or wait in Unplaced",
	readme:
		"Chapters after a push (CAR-540): split PS1 with your agent, then the owner pushes PS2 (`pnpm gallery-case chapters-push --reuse-pr`). A line between kept lines of one chapter (`bucket.ts`, `middleware.ts`) joins it; a new file, a test block after a file's last kept line and a rewritten config block wait in **Unplaced** with their count; **Place them** asks the agent. Reset to PS1 with `--upto 1 --reuse-pr`.",
	base: {
		message: "shelf-api: books API",
		files: {
			"package.json": PACKAGE,
			"src/config.ts": config(""),
			"src/server.ts": SERVER,
			"src/api/middleware.ts": MIDDLEWARE_BASE,
			"src/api/routes.ts": ROUTES,
		},
	},
	patchsets: [
		{
			message: "Rate limit the API per client",
			files: {
				"src/limit/bucket.ts": bucket(false),
				"src/limit/bucket.test.ts": BUCKET_TEST,
				"src/limit/keys.ts": KEYS,
				"src/api/middleware.ts": middleware(false),
				"src/config.ts": config(CONFIG_PS1),
				"src/server.ts": SERVER.replace(
					'import { accessLog, requestId } from "./api/middleware";\n',
					'import { accessLog, rateLimit, requestId } from "./api/middleware";\n',
				).replace(
					'app.use("/api", routes);\n',
					'app.use("/api", rateLimit(config.rateLimit));\napp.use("/api", routes);\n',
				),
				"docs/rate-limits.md": DOCS,
			},
		},
		{
			message: "Shared buckets, retry-after, zero-cost takes",
			files: {
				"src/limit/bucket.ts": bucket(true),
				"src/limit/bucket.test.ts": BUCKET_TEST + BUCKET_TEST_PS2,
				"src/limit/store.ts": STORE,
				"src/api/middleware.ts": middleware(true),
				"src/config.ts": config(CONFIG_PS2),
				"package.json": PACKAGE.replace(
					'    "express": "^4.21.0"\n',
					'    "express": "^4.21.0",\n    "redis": "^4.7.0"\n',
				),
				"src/server.ts": SERVER.replace(
					'import { accessLog, requestId } from "./api/middleware";\n',
					'import { accessLog, rateLimit, requestId } from "./api/middleware";\n',
				).replace('app.use("/api", routes);\n', SERVER_LIMITS_PS2),
			},
		},
	],
	body: BODY,
});
