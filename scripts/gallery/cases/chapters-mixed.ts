import { createHash } from "node:crypto";
import { code, defineCase } from "../case";

/**
 * CAR-540: a large mixed PR worth splitting. One feature (overdue fines
 * and email reminders for a library's loans) cut across the database, the
 * fine rules, the reminders, the API and the web page, each with its tests,
 * plus what a split puts in Housekeeping: a regenerated lockfile, a pure
 * rename and formatting-only edits (single to double quotes). Two files
 * are cut: `src/util/dates.ts` (and its test) serves both the fines and the
 * reminders, and `src/config.ts` holds the fines' settings beside a
 * formatting-only rewrite of the rest. One push, no marks.
 */

// ---- Housekeeping: the formatter, the lockfile --------------------------

/** The formatter's one change: single quotes become double quotes. */
const doubleQuotes = (s: string) => s.replaceAll("'", '"');

/** A lockfile entry, its integrity derived from its name (no real package's). */
function lockEntry(name: string, version: string, deps: string[] = []) {
	const integrity = createHash("sha512")
		.update(`${name}@${version}`)
		.digest("base64");
	const lines = [
		`  ${name}@${version}:`,
		`    resolution: {integrity: sha512-${integrity}}`,
		"    engines: {node: '>=18'}",
	];
	if (deps.length > 0) {
		lines.push("    dependencies:");
		for (const d of deps) lines.push(`      ${d}`);
	}
	return lines.join("\n");
}

type Pkg = [name: string, version: string, deps?: string[]];

const LOCK_BASE: Pkg[] = [
	["accepts", "1.3.8", ["mime-types: 2.1.35", "negotiator: 0.6.3"]],
	["body-parser", "1.20.2", ["bytes: 3.1.2", "depd: 2.0.0", "type-is: 1.6.18"]],
	["bytes", "3.1.2"],
	["cookie", "0.6.0"],
	["debug", "2.6.9", ["ms: 2.0.0"]],
	["depd", "2.0.0"],
	[
		"express",
		"4.19.2",
		["accepts: 1.3.8", "body-parser: 1.20.2", "cookie: 0.6.0", "debug: 2.6.9"],
	],
	["mime-db", "1.52.0"],
	["mime-types", "2.1.35", ["mime-db: 1.52.0"]],
	["ms", "2.0.0"],
	["negotiator", "0.6.3"],
	[
		"pg",
		"8.11.3",
		["pg-connection-string: 2.6.2", "pg-pool: 3.6.1", "pg-protocol: 1.6.0"],
	],
	["pg-connection-string", "2.6.2"],
	["pg-pool", "3.6.1"],
	["pg-protocol", "1.6.0"],
	["react", "18.2.0", ["loose-envify: 1.4.0"]],
	["react-dom", "18.2.0", ["loose-envify: 1.4.0", "scheduler: 0.23.0"]],
	["loose-envify", "1.4.0"],
	["scheduler", "0.23.0", ["loose-envify: 1.4.0"]],
	["type-is", "1.6.18", ["mime-types: 2.1.35"]],
	["typescript", "5.4.5"],
	["vitest", "1.6.0", ["vite: 5.2.11"]],
	["vite", "5.2.11", ["esbuild: 0.20.2", "rollup: 4.17.2"]],
	["esbuild", "0.20.2"],
	["rollup", "4.17.2"],
];

/** The lockfile after `pnpm install`: the new mail packages, and a few bumps it took along. */
const LOCK_AFTER: Pkg[] = [
	...LOCK_BASE.map(([name, version, deps]): Pkg => {
		const bumped: Record<string, string> = {
			express: "4.21.2",
			"body-parser": "1.20.3",
			cookie: "0.7.1",
			pg: "8.13.1",
			"pg-pool": "3.7.0",
			"pg-protocol": "1.7.0",
			typescript: "5.6.3",
		};
		const fix = (d: string) => {
			const [n] = d.split(": ");
			return bumped[n as string] ? `${n}: ${bumped[n as string]}` : d;
		};
		return [name, bumped[name] ?? version, deps?.map(fix)];
	}),
	["nodemailer", "6.9.16"],
	["p-limit", "5.0.0", ["yocto-queue: 1.1.1"]],
	["yocto-queue", "1.1.1"],
	["mjml-core", "4.15.3", ["juice: 10.0.1", "html-minifier: 4.0.0"]],
	["juice", "10.0.1", ["cheerio: 1.0.0", "commander: 6.2.1"]],
	["html-minifier", "4.0.0", ["camel-case: 3.0.0", "clean-css: 4.2.4"]],
	["cheerio", "1.0.0"],
	["commander", "6.2.1"],
	["camel-case", "3.0.0"],
	["clean-css", "4.2.4"],
];

const lockfile = (pkgs: Pkg[], deps: Record<string, string>) => {
	const sorted = [...pkgs].sort((a, b) => a[0].localeCompare(b[0]));
	const importers = Object.entries(deps)
		.map(
			([n, v]) =>
				`      ${n}:\n        specifier: ${v}\n        version: ${(pkgs.find((p) => p[0] === n) as Pkg)[1]}`,
		)
		.join("\n");
	return `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
${importers}

packages:

${sorted.map(([n, v, d]) => lockEntry(n, v, d)).join("\n\n")}
`;
};

const DEPS_BASE = {
	express: "^4.19.0",
	pg: "^8.11.0",
	react: "^18.2.0",
	"react-dom": "^18.2.0",
};
const DEPS_AFTER = {
	express: "^4.21.0",
	"mjml-core": "^4.15.0",
	nodemailer: "^6.9.0",
	"p-limit": "^5.0.0",
	pg: "^8.13.0",
	react: "^18.2.0",
	"react-dom": "^18.2.0",
};

const packageJson = (deps: Record<string, string>) =>
	`${JSON.stringify(
		{
			name: "lendly",
			private: true,
			type: "module",
			scripts: {
				dev: "vite",
				server: "tsx src/api/server.ts",
				migrate: "tsx scripts/migrate.ts",
				test: "vitest run",
			},
			dependencies: deps,
			devDependencies: { typescript: "^5.4.0", vitest: "^1.6.0" },
		},
		null,
		2,
	)}\n`;

// ---- config: formatting everywhere, the fines' settings in the middle ----

const config = (fines: string) => code`
export interface Config {
  port: number;
  databaseUrl: string;
  publicUrl: string;
  mail: { host: string; port: number; from: string };
${fines ? FINES_CONFIG_TYPE : ""}}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? '3000'),
    databaseUrl: env.DATABASE_URL ?? 'postgres://localhost/lendly',
    publicUrl: env.PUBLIC_URL ?? 'http://localhost:3000',
    mail: {
      host: env.SMTP_HOST ?? 'localhost',
      port: Number(env.SMTP_PORT ?? '1025'),
      from: env.MAIL_FROM ?? 'Lendly <noreply@lendly.example>',
    },
${fines}  };
}
`;

const FINES_CONFIG_TYPE = code`
  fines: {
    centsPerDay: number;
    graceDays: number;
    capCents: number;
    reminderDays: number[];
  };
`;

const FINES_CONFIG = code`
    fines: {
      centsPerDay: Number(env.FINE_CENTS_PER_DAY ?? "25"),
      graceDays: Number(env.FINE_GRACE_DAYS ?? "2"),
      capCents: Number(env.FINE_CAP_CENTS ?? "1000"),
      reminderDays: (env.REMINDER_DAYS ?? "-2,1,7").split(",").map(Number),
    },
`;

// ---- the database --------------------------------------------------------

const schema = (fines: boolean) => code`
export interface Book {
  id: string;
  title: string;
  author: string;
  isbn: string | null;
  replacementCents: number;
}

export interface Member {
  id: string;
  name: string;
  email: string;
  joinedAt: Date;
}

export interface Loan {
  id: string;
  bookId: string;
  memberId: string;
  borrowedAt: Date;
  dueAt: Date;
  returnedAt: Date | null;
}
${fines ? FINE_TYPE : ""}`;

const FINE_TYPE = code`

/** A fine on a loan: charged once it is returned late, or written off. */
export interface Fine {
  id: string;
  loanId: string;
  memberId: string;
  amountCents: number;
  reason: "late" | "lost";
  chargedAt: Date;
  paidAt: Date | null;
  waivedBy: string | null;
}

/** Which reminders a loan has had, so none goes out twice. */
export interface ReminderSent {
  loanId: string;
  kind: "due-soon" | "overdue" | "final";
  sentAt: Date;
}
`;

const MIGRATION = code`
-- Fines on late or lost loans, and the reminders sent about them.

CREATE TABLE fines (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id      uuid NOT NULL REFERENCES loans (id),
  member_id    uuid NOT NULL REFERENCES members (id),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  reason       text NOT NULL CHECK (reason IN ('late', 'lost')),
  charged_at   timestamptz NOT NULL DEFAULT now(),
  paid_at      timestamptz,
  waived_by    text
);

CREATE INDEX fines_member_unpaid ON fines (member_id) WHERE paid_at IS NULL AND waived_by IS NULL;
CREATE UNIQUE INDEX fines_one_per_loan ON fines (loan_id, reason);

CREATE TABLE reminders_sent (
  loan_id uuid NOT NULL REFERENCES loans (id),
  kind    text NOT NULL CHECK (kind IN ('due-soon', 'overdue', 'final')),
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (loan_id, kind)
);
`;

const LOANS_REPO = code`
import type { Pool } from "pg";
import type { Loan } from "./schema";

const row = (r: Record<string, unknown>): Loan => ({
  id: r.id as string,
  bookId: r.book_id as string,
  memberId: r.member_id as string,
  borrowedAt: r.borrowed_at as Date,
  dueAt: r.due_at as Date,
  returnedAt: (r.returned_at as Date | null) ?? null,
});

export class LoansRepo {
  constructor(private readonly db: Pool) {}

  async find(id: string): Promise<Loan | null> {
    const { rows } = await this.db.query("SELECT * FROM loans WHERE id = $1", [id]);
    return rows[0] ? row(rows[0]) : null;
  }

  async openFor(memberId: string): Promise<Loan[]> {
    const { rows } = await this.db.query(
      "SELECT * FROM loans WHERE member_id = $1 AND returned_at IS NULL ORDER BY due_at",
      [memberId],
    );
    return rows.map(row);
  }

  async open(): Promise<Loan[]> {
    const { rows } = await this.db.query(
      "SELECT * FROM loans WHERE returned_at IS NULL ORDER BY due_at",
    );
    return rows.map(row);
  }

  async markReturned(id: string, at: Date): Promise<Loan> {
    const { rows } = await this.db.query(
      "UPDATE loans SET returned_at = $2 WHERE id = $1 RETURNING *",
      [id, at],
    );
    return row(rows[0]);
  }
}
`;

const FINES_REPO = code`
import type { Pool } from "pg";
import type { Fine, ReminderSent } from "./schema";

const row = (r: Record<string, unknown>): Fine => ({
  id: r.id as string,
  loanId: r.loan_id as string,
  memberId: r.member_id as string,
  amountCents: r.amount_cents as number,
  reason: r.reason as Fine["reason"],
  chargedAt: r.charged_at as Date,
  paidAt: (r.paid_at as Date | null) ?? null,
  waivedBy: (r.waived_by as string | null) ?? null,
});

export class FinesRepo {
  constructor(private readonly db: Pool) {}

  /** Charges a fine; a second charge for the same loan and reason is a no-op. */
  async charge(fine: Pick<Fine, "loanId" | "memberId" | "amountCents" | "reason">): Promise<Fine | null> {
    if (fine.amountCents <= 0) return null;
    const { rows } = await this.db.query(
      "INSERT INTO fines (loan_id, member_id, amount_cents, reason) VALUES ($1, $2, $3, $4) " +
        "ON CONFLICT (loan_id, reason) DO NOTHING RETURNING *",
      [fine.loanId, fine.memberId, fine.amountCents, fine.reason],
    );
    return rows[0] ? row(rows[0]) : null;
  }

  async unpaidFor(memberId: string): Promise<Fine[]> {
    const { rows } = await this.db.query(
      "SELECT * FROM fines WHERE member_id = $1 AND paid_at IS NULL AND waived_by IS NULL ORDER BY charged_at",
      [memberId],
    );
    return rows.map(row);
  }

  async pay(id: string, at: Date): Promise<Fine | null> {
    const { rows } = await this.db.query(
      "UPDATE fines SET paid_at = $2 WHERE id = $1 AND paid_at IS NULL AND waived_by IS NULL RETURNING *",
      [id, at],
    );
    return rows[0] ? row(rows[0]) : null;
  }

  async waive(id: string, by: string): Promise<Fine | null> {
    const { rows } = await this.db.query(
      "UPDATE fines SET waived_by = $2 WHERE id = $1 AND paid_at IS NULL RETURNING *",
      [id, by],
    );
    return rows[0] ? row(rows[0]) : null;
  }

  async remindersSent(loanId: string): Promise<ReminderSent["kind"][]> {
    const { rows } = await this.db.query("SELECT kind FROM reminders_sent WHERE loan_id = $1", [loanId]);
    return rows.map((r) => r.kind as ReminderSent["kind"]);
  }

  /** Records a reminder; false when it had already been sent. */
  async recordReminder(loanId: string, kind: ReminderSent["kind"]): Promise<boolean> {
    const { rowCount } = await this.db.query(
      "INSERT INTO reminders_sent (loan_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [loanId, kind],
    );
    return rowCount === 1;
  }
}
`;

const FINES_REPO_TEST = code`
import { beforeEach, describe, expect, it } from "vitest";
import { testDb } from "../../test/db";
import { FinesRepo } from "./fines";

describe("FinesRepo", () => {
  let repo: FinesRepo;
  let loanId: string;
  let memberId: string;

  beforeEach(async () => {
    const db = await testDb();
    repo = new FinesRepo(db.pool);
    ({ loanId, memberId } = await db.seedLoan({ dueDaysAgo: 5 }));
  });

  it("charges a fine once per loan and reason", async () => {
    const first = await repo.charge({ loanId, memberId, amountCents: 75, reason: "late" });
    const again = await repo.charge({ loanId, memberId, amountCents: 75, reason: "late" });
    expect(first?.amountCents).toBe(75);
    expect(again).toBeNull();
    expect(await repo.unpaidFor(memberId)).toHaveLength(1);
  });

  it("charges nothing for zero", async () => {
    expect(await repo.charge({ loanId, memberId, amountCents: 0, reason: "late" })).toBeNull();
    expect(await repo.unpaidFor(memberId)).toEqual([]);
  });

  it("drops a paid or waived fine from what is owed", async () => {
    const late = await repo.charge({ loanId, memberId, amountCents: 75, reason: "late" });
    const lost = await repo.charge({ loanId, memberId, amountCents: 1999, reason: "lost" });
    await repo.pay(late!.id, new Date());
    await repo.waive(lost!.id, "desk:anna");
    expect(await repo.unpaidFor(memberId)).toEqual([]);
  });

  it("can't pay a waived fine", async () => {
    const fine = await repo.charge({ loanId, memberId, amountCents: 75, reason: "late" });
    await repo.waive(fine!.id, "desk:anna");
    expect(await repo.pay(fine!.id, new Date())).toBeNull();
  });

  it("records each reminder once", async () => {
    expect(await repo.recordReminder(loanId, "overdue")).toBe(true);
    expect(await repo.recordReminder(loanId, "overdue")).toBe(false);
    expect(await repo.remindersSent(loanId)).toEqual(["overdue"]);
  });
});
`;

// ---- money: renamed, untouched -------------------------------------------

const MONEY = code`
/** Cents as the library shows them: "$1.25". */
export function formatCents(cents: number, currency = "USD"): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
}

/** Adds amounts in cents, never through floating point. */
export function sumCents(amounts: readonly number[]): number {
  let total = 0;
  for (const a of amounts) {
    if (!Number.isInteger(a)) throw new Error("not a whole number of cents: " + a);
    total += a;
  }
  return total;
}
`;

// ---- dates: one cut file, two chapters -----------------------------------

const dates = (fines: boolean, reminders: boolean) => code`
const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC of the day \`d\` falls on. */
export function startOfDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** \`d\` moved by \`days\` whole days. */
export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * DAY_MS);
}

/** Whole days from \`a\` to \`b\` (negative when \`b\` is earlier). */
export function daysBetween(a: Date, b: Date): number {
  return Math.round((startOfDay(b).getTime() - startOfDay(a).getTime()) / DAY_MS);
}
${fines ? DATES_FINES : ""}
/** "3 Mar 2025", as the library's letters write dates. */
export function formatDay(d: Date): string {
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
${reminders ? DATES_REMINDERS : ""}`;

const DATES_FINES = code`

/**
 * Days a loan is overdue on \`today\`: 0 until its due day has passed.
 * Days the library is closed don't count (\`closed\`: weekdays, 0 = Sunday).
 */
export function daysOverdue(dueAt: Date, today: Date, closed: readonly number[] = [0]): number {
  let days = 0;
  for (let d = addDays(startOfDay(dueAt), 1); d <= startOfDay(today); d = addDays(d, 1)) {
    if (!closed.includes(d.getUTCDay())) days++;
  }
  return days;
}
`;

const DATES_REMINDERS = code`

/**
 * When a reminder \`offsetDays\` from \`dueAt\` goes out: 9:00 UTC that day,
 * so nobody gets a letter about their books at night.
 */
export function reminderAt(dueAt: Date, offsetDays: number): Date {
  const day = addDays(startOfDay(dueAt), offsetDays);
  return new Date(day.getTime() + 9 * 60 * 60 * 1000);
}
`;

const DATES_TEST = code`
import { describe, expect, it } from "vitest";
import { daysOverdue, reminderAt } from "./dates";

const day = (s: string) => new Date(s + "T12:00:00Z");

describe("daysOverdue", () => {
  it("is 0 on the due day and before", () => {
    expect(daysOverdue(day("2025-03-05"), day("2025-03-05"))).toBe(0);
    expect(daysOverdue(day("2025-03-05"), day("2025-03-01"))).toBe(0);
  });

  it("counts the days since, without Sundays", () => {
    // Due Wednesday 5 March; Sunday 9 March doesn't count.
    expect(daysOverdue(day("2025-03-05"), day("2025-03-08"))).toBe(3);
    expect(daysOverdue(day("2025-03-05"), day("2025-03-10"))).toBe(4);
  });

  it("skips every closed weekday it is given", () => {
    expect(daysOverdue(day("2025-03-05"), day("2025-03-10"), [0, 6])).toBe(3);
  });
});

describe("reminderAt", () => {
  it("is 9:00 UTC on the day, before or after the due day", () => {
    expect(reminderAt(day("2025-03-05"), -2).toISOString()).toBe("2025-03-03T09:00:00.000Z");
    expect(reminderAt(day("2025-03-05"), 7).toISOString()).toBe("2025-03-12T09:00:00.000Z");
  });
});
`;

// ---- the fine rules ------------------------------------------------------

const POLICY = code`
import type { Config } from "../config";
import type { Book, Loan } from "../db/schema";
import { daysOverdue } from "../util/dates";

export interface FineQuote {
  /** What the member owes for this loan if it came back today. */
  amountCents: number;
  /** Days counted: overdue days past the grace days. */
  days: number;
  /** The fine reached the cap: more days add nothing. */
  capped: boolean;
  /** Lost: overdue so long the book is charged as lost instead. */
  lost: boolean;
}

/** After this many overdue days a loan counts as lost. */
export const LOST_AFTER_DAYS = 60;

/**
 * The fine for a loan on \`today\`. Rules, in order:
 * 1. Nothing until the grace days have passed; then every overdue day
 *    counts, the grace days too (a loan 3 days late with 2 grace days pays 3).
 * 2. The fine stops at the cap.
 * 3. A loan overdue LOST_AFTER_DAYS or more is lost: the book's
 *    replacement cost, not the late fine (never both).
 * Returned books are quoted at their return day.
 */
export function quoteFine(
  loan: Loan,
  book: Pick<Book, "replacementCents">,
  rules: Config["fines"],
  today: Date,
): FineQuote {
  const until = loan.returnedAt ?? today;
  const overdue = daysOverdue(loan.dueAt, until);
  if (overdue <= rules.graceDays) {
    return { amountCents: 0, days: 0, capped: false, lost: false };
  }
  if (loan.returnedAt === null && overdue >= LOST_AFTER_DAYS) {
    return { amountCents: book.replacementCents, days: overdue, capped: false, lost: true };
  }
  const uncapped = overdue * rules.centsPerDay;
  const capped = uncapped >= rules.capCents;
  return {
    amountCents: capped ? rules.capCents : uncapped,
    days: overdue,
    capped,
    lost: false,
  };
}

/** A member with this much unpaid can't borrow until they pay. */
export function blocksBorrowing(unpaidCents: number, rules: Config["fines"]): boolean {
  return unpaidCents >= rules.capCents;
}
`;

const POLICY_TEST = code`
import { describe, expect, it } from "vitest";
import type { Loan } from "../db/schema";
import { blocksBorrowing, LOST_AFTER_DAYS, quoteFine } from "./policy";

const rules = { centsPerDay: 25, graceDays: 2, capCents: 1000, reminderDays: [] };
const book = { replacementCents: 2499 };
const day = (s: string) => new Date(s + "T12:00:00Z");

function loan(dueAt: string, returnedAt: string | null = null): Loan {
  return {
    id: "loan-1",
    bookId: "book-1",
    memberId: "member-1",
    borrowedAt: day("2025-02-01"),
    dueAt: day(dueAt),
    returnedAt: returnedAt ? day(returnedAt) : null,
  };
}

describe("quoteFine", () => {
  it("charges nothing within the grace days", () => {
    expect(quoteFine(loan("2025-03-05"), book, rules, day("2025-03-07")).amountCents).toBe(0);
  });

  it("counts every overdue day once the grace days have passed", () => {
    // Thu 6, Fri 7, Sat 8: three days, 75 cents.
    const q = quoteFine(loan("2025-03-05"), book, rules, day("2025-03-08"));
    expect(q).toEqual({ amountCents: 75, days: 3, capped: false, lost: false });
  });

  it("stops at the cap", () => {
    const q = quoteFine(loan("2025-03-05"), book, rules, day("2025-04-20"));
    expect(q.amountCents).toBe(1000);
    expect(q.capped).toBe(true);
  });

  it("charges the replacement cost, not the fine, for a lost book", () => {
    const q = quoteFine(loan("2025-01-02"), book, rules, day("2025-04-01"));
    expect(q.days).toBeGreaterThanOrEqual(LOST_AFTER_DAYS);
    expect(q).toMatchObject({ amountCents: 2499, lost: true });
  });

  it("quotes a returned book at its return day, never as lost", () => {
    const q = quoteFine(loan("2025-01-02", "2025-01-06"), book, rules, day("2025-06-01"));
    expect(q).toEqual({ amountCents: 75, days: 3, capped: false, lost: false });
  });
});

describe("blocksBorrowing", () => {
  it("blocks from the cap on", () => {
    expect(blocksBorrowing(999, rules)).toBe(false);
    expect(blocksBorrowing(1000, rules)).toBe(true);
  });
});
`;

// ---- reminders: the largest area, in three natural parts -----------------
// Scheduling (scheduler, members' preferences), letters (one per loan, or a
// daily digest) and mail (SMTP with retries, a development outbox), each
// with its tests: over 600 changed lines, where the guide cuts subchapters.

const TRANSPORT_BASE = code`
import nodemailer from "nodemailer";
import type { Config } from "../config";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export class Transport {
  private readonly smtp: nodemailer.Transporter;

  constructor(private readonly config: Config["mail"]) {
    this.smtp = nodemailer.createTransport({ host: config.host, port: config.port });
  }

  async send(mail: Mail): Promise<void> {
    await this.smtp.sendMail({ from: this.config.from, ...mail });
  }
}
`;

const TRANSPORT_AFTER = code`
import nodemailer from "nodemailer";
import type { Config } from "../config";
import type { Letter } from "../reminders/templates";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** What sends a reminder letter: SMTP here, a folder in development (outbox.ts). */
export interface LetterSender {
  sendLetter(to: string, letter: Letter): Promise<void>;
}

type Smtp = Pick<nodemailer.Transporter, "sendMail">;

/** SMTP answers 4xx for "try again later": a full mailbox, greylisting, a busy server. */
function transient(error: unknown): boolean {
  const code = (error as { responseCode?: number } | null)?.responseCode;
  return code !== undefined && code >= 400 && code < 500;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class Transport implements LetterSender {
  private readonly smtp: Smtp;

  constructor(
    private readonly config: Config["mail"],
    smtp?: Smtp,
    private readonly sleep: (ms: number) => Promise<void> = wait,
  ) {
    this.smtp = smtp ?? nodemailer.createTransport({ host: config.host, port: config.port });
  }

  async send(mail: Mail): Promise<void> {
    await this.smtp.sendMail({ from: this.config.from, ...mail });
  }

  /**
   * Sends a letter, tagged so replies reach the desk, not the void. A
   * transient refusal is tried again after 1, 2 and 4 seconds; a permanent
   * one (5xx: no such mailbox) throws at once.
   */
  async sendLetter(to: string, letter: Letter): Promise<void> {
    const mail = {
      from: this.config.from,
      to,
      replyTo: "desk@lendly.example",
      subject: letter.subject,
      text: letter.text,
      html: letter.html,
      headers: { "X-Lendly-Letter": letter.kind },
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await this.smtp.sendMail(mail);
        return;
      } catch (error) {
        if (!transient(error) || attempt >= 3) throw error;
        await this.sleep(1000 * 2 ** attempt);
      }
    }
  }
}
`;

const TRANSPORT_TEST = code`
import { describe, expect, it, vi } from "vitest";
import type { Letter } from "../reminders/templates";
import { Transport } from "./transport";

const config = { host: "smtp.test", port: 25, from: "Lendly <noreply@lendly.example>" };
const letter: Letter = { kind: "overdue", subject: "Overdue: Dune", text: "Hi", html: "<p>Hi</p>" };
const refusal = (responseCode: number) => Object.assign(new Error("refused"), { responseCode });

function transport(...outcomes: (Error | null)[]) {
  const sendMail = vi.fn(async () => {
    const next = outcomes.shift();
    if (next) throw next;
    return {};
  });
  const slept: number[] = [];
  const t = new Transport(config, { sendMail } as never, async (ms) => {
    slept.push(ms);
  });
  return { t, sendMail, slept };
}

describe("Transport.sendLetter", () => {
  it("tags the letter and sets the desk as the reply address", async () => {
    const { t, sendMail } = transport(null);
    await t.sendLetter("ada@example.com", letter);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "ada@example.com",
        replyTo: "desk@lendly.example",
        headers: { "X-Lendly-Letter": "overdue" },
      }),
    );
  });

  it("tries a transient refusal again, waiting longer each time", async () => {
    const { t, sendMail, slept } = transport(refusal(451), refusal(421), null);
    await t.sendLetter("ada@example.com", letter);
    expect(sendMail).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([1000, 2000]);
  });

  it("gives up after four tries", async () => {
    const { t, sendMail } = transport(refusal(451), refusal(451), refusal(451), refusal(451), null);
    await expect(t.sendLetter("ada@example.com", letter)).rejects.toThrow("refused");
    expect(sendMail).toHaveBeenCalledTimes(4);
  });

  it("never tries a permanent refusal again", async () => {
    const { t, sendMail, slept } = transport(refusal(550));
    await expect(t.sendLetter("nobody@example.com", letter)).rejects.toThrow("refused");
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });
});
`;

const OUTBOX = code`
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Letter } from "../reminders/templates";
import type { LetterSender } from "./transport";

/**
 * Development's transport: each letter is written to \`dir\` as a text file
 * with its headers, and its HTML beside it, so letters can be read without
 * an SMTP server. The server picks it when SMTP_HOST is "outbox".
 */
export class OutboxTransport implements LetterSender {
  private count = 0;

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async sendLetter(to: string, letter: Letter): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    this.count++;
    const stamp = this.now().toISOString().replace(/[:.]/g, "-");
    const name = stamp + "-" + String(this.count).padStart(3, "0") + "-" + letter.kind;
    const head = ["To: " + to, "Subject: " + letter.subject, "X-Lendly-Letter: " + letter.kind];
    await writeFile(join(this.dir, name + ".txt"), head.join("\n") + "\n\n" + letter.text);
    await writeFile(join(this.dir, name + ".html"), letter.html);
  }
}
`;

const OUTBOX_TEST = code`
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OutboxTransport } from "./outbox";

describe("OutboxTransport", () => {
  it("writes each letter as text and HTML, in the order sent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "outbox-"));
    const outbox = new OutboxTransport(dir, () => new Date("2025-03-06T09:00:00Z"));
    await outbox.sendLetter("ada@example.com", { kind: "overdue", subject: "Overdue: Dune", text: "Hi Ada", html: "<p>Hi Ada</p>" });
    await outbox.sendLetter("bo@example.com", { kind: "final", subject: "Final notice: Emma", text: "Hi Bo", html: "<p>Hi Bo</p>" });
    const files = (await readdir(dir)).sort();
    expect(files).toEqual([
      "2025-03-06T09-00-00-000Z-001-overdue.html",
      "2025-03-06T09-00-00-000Z-001-overdue.txt",
      "2025-03-06T09-00-00-000Z-002-final.html",
      "2025-03-06T09-00-00-000Z-002-final.txt",
    ]);
    const text = await readFile(join(dir, files[1] as string), "utf8");
    expect(text).toBe("To: ada@example.com\nSubject: Overdue: Dune\nX-Lendly-Letter: overdue\n\nHi Ada");
  });
});
`;

const TEMPLATES = code`
import type { Book, Loan, Member } from "../db/schema";
import { formatCents } from "../util/money";
import { formatDay } from "../util/dates";

export type LetterKind = "due-soon" | "overdue" | "final";

export interface Letter {
  kind: LetterKind | "digest";
  subject: string;
  text: string;
  html: string;
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** What a letter of each kind says about a book due on \`due\`, and its subject. */
export function sentence(kind: LetterKind, title: string, due: string): [string, string] {
  switch (kind) {
    case "due-soon":
      return ["is due back on " + due + ".", "Due soon: " + title];
    case "overdue":
      return ["was due back on " + due + ".", "Overdue: " + title];
    case "final":
      return ["was due back on " + due + " and will soon be charged as lost.", "Final notice: " + title];
  }
}

/**
 * A reminder letter. The text is the letter; the HTML is the same words
 * with the book's title in bold and a link to the member's loans. Every
 * name and title is escaped: they come from members and the catalogue.
 */
export function letter(
  kind: LetterKind,
  member: Pick<Member, "name">,
  book: Pick<Book, "title">,
  loan: Pick<Loan, "dueAt">,
  fineCents: number,
  loansUrl: string,
): Letter {
  const [what, subject] = sentence(kind, book.title, formatDay(loan.dueAt));
  const fine = fineCents > 0 ? " The fine so far is " + formatCents(fineCents) + "." : "";
  const text =
    "Hi " + member.name + ",\n\n" +
    '"' + book.title + '" ' + what + fine + "\n\n" +
    "Your loans: " + loansUrl + "\n";
  const html =
    "<p>Hi " + escapeHtml(member.name) + ",</p>" +
    "<p><b>" + escapeHtml(book.title) + "</b> " + escapeHtml(what + fine) + "</p>" +
    '<p><a href="' + escapeHtml(loansUrl) + '">Your loans</a></p>';
  return { kind, subject, text, html };
}
`;

const TEMPLATES_TEST = code`
import { describe, expect, it } from "vitest";
import { letter, sentence } from "./templates";

const due = { dueAt: new Date("2025-03-05T12:00:00Z") };
const url = "https://lendly.example/loans";

describe("letter", () => {
  it("names the book and the due day", () => {
    const l = letter("due-soon", { name: "Ada" }, { title: "Dune" }, due, 0, url);
    expect(l.subject).toBe("Due soon: Dune");
    expect(l.text).toContain('"Dune" is due back on 5 Mar 2025.');
    expect(l.text).not.toContain("fine");
  });

  it("says the fine so far once there is one", () => {
    const l = letter("overdue", { name: "Ada" }, { title: "Dune" }, due, 125, url);
    expect(l.text).toContain("The fine so far is $1.25.");
  });

  it("escapes names and titles in the HTML", () => {
    const l = letter("final", { name: "<Ada>" }, { title: 'A "B" & C' }, due, 0, url);
    expect(l.html).toContain("&lt;Ada&gt;");
    expect(l.html).toContain("A &quot;B&quot; &amp; C");
    expect(l.html).not.toContain("<Ada>");
  });
});

describe("sentence", () => {
  it("warns of the lost charge only in a final notice", () => {
    expect(sentence("final", "Dune", "5 Mar 2025")[0]).toContain("charged as lost");
    expect(sentence("overdue", "Dune", "5 Mar 2025")[0]).not.toContain("lost");
  });
});
`;

const DIGEST = code`
import type { Book, Loan, Member } from "../db/schema";
import { formatDay } from "../util/dates";
import { formatCents, sumCents } from "../util/money";
import { escapeHtml, type Letter, type LetterKind, sentence } from "./templates";

export interface DigestItem {
  kind: LetterKind;
  book: Pick<Book, "title">;
  loan: Pick<Loan, "dueAt">;
  fineCents: number;
}

/** Final notices first, then overdue books, then the ones due soon. */
const ORDER: Record<LetterKind, number> = { final: 0, overdue: 1, "due-soon": 2 };

/**
 * One letter for every reminder a member has today, for members who asked
 * for a digest. Its subject says the most urgent thing in it; its body
 * lists each book with what a single letter would have said, and the
 * fines together.
 */
export function digestLetter(member: Pick<Member, "name">, items: readonly DigestItem[], loansUrl: string): Letter {
  if (items.length === 0) throw new Error("a digest needs at least one reminder");
  const sorted = [...items].sort(
    (a, b) => ORDER[a.kind] - ORDER[b.kind] || a.loan.dueAt.getTime() - b.loan.dueAt.getTime(),
  );
  const lines = sorted.map((item) => {
    const [what] = sentence(item.kind, item.book.title, formatDay(item.loan.dueAt));
    return { title: item.book.title, what };
  });
  const finals = sorted.filter((i) => i.kind === "final").length;
  const subject =
    finals > 0
      ? "Final notice: " + finals + (finals === 1 ? " book" : " books") + " about to be charged as lost"
      : items.length + " library books need you";
  const fineCents = sumCents(sorted.map((i) => i.fineCents));
  const fine = fineCents > 0 ? "Fines so far: " + formatCents(fineCents) + "." : "";
  const text =
    "Hi " + member.name + ",\n\n" +
    lines.map((l) => '- "' + l.title + '" ' + l.what).join("\n") + "\n\n" +
    (fine ? fine + "\n\n" : "") +
    "Your loans: " + loansUrl + "\n";
  const html =
    "<p>Hi " + escapeHtml(member.name) + ",</p><ul>" +
    lines.map((l) => "<li><b>" + escapeHtml(l.title) + "</b> " + escapeHtml(l.what) + "</li>").join("") +
    "</ul>" +
    (fine ? "<p>" + escapeHtml(fine) + "</p>" : "") +
    '<p><a href="' + escapeHtml(loansUrl) + '">Your loans</a></p>';
  return { kind: "digest", subject, text, html };
}
`;

const DIGEST_TEST = code`
import { describe, expect, it } from "vitest";
import { digestLetter, type DigestItem } from "./digest";

const url = "https://lendly.example/loans";
const item = (kind: DigestItem["kind"], title: string, due: string, fineCents = 0): DigestItem => ({
  kind,
  book: { title },
  loan: { dueAt: new Date(due + "T12:00:00Z") },
  fineCents,
});

describe("digestLetter", () => {
  it("lists final notices first, then overdue, then due soon", () => {
    const l = digestLetter({ name: "Ada" }, [
      item("due-soon", "Emma", "2025-03-10"),
      item("overdue", "Dune", "2025-03-01", 100),
      item("final", "Ulysses", "2025-02-20", 1000),
    ], url);
    const order = ["Ulysses", "Dune", "Emma"].map((t) => l.text.indexOf(t));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(l.kind).toBe("digest");
  });

  it("names the final notices in its subject, else counts the books", () => {
    expect(digestLetter({ name: "Ada" }, [item("final", "Dune", "2025-02-20")], url).subject).toBe(
      "Final notice: 1 book about to be charged as lost",
    );
    expect(
      digestLetter({ name: "Ada" }, [item("overdue", "Dune", "2025-03-01"), item("due-soon", "Emma", "2025-03-10")], url)
        .subject,
    ).toBe("2 library books need you");
  });

  it("adds the fines together, and says nothing of fines without any", () => {
    const owed = digestLetter({ name: "Ada" }, [item("overdue", "Dune", "2025-03-01", 125), item("overdue", "Emma", "2025-03-02", 100)], url);
    expect(owed.text).toContain("Fines so far: $2.25.");
    const none = digestLetter({ name: "Ada" }, [item("due-soon", "Emma", "2025-03-10")], url);
    expect(none.text).not.toContain("Fines");
  });

  it("escapes titles in the HTML", () => {
    const l = digestLetter({ name: "Ada" }, [item("overdue", "<script>", "2025-03-01")], url);
    expect(l.html).toContain("&lt;script&gt;");
    expect(l.html).not.toContain("<script>");
  });

  it("refuses an empty digest", () => {
    expect(() => digestLetter({ name: "Ada" }, [], url)).toThrow();
  });
});
`;

const PREFS_MIGRATION = code`
-- Members' reminder preferences: none means the library's defaults.

CREATE TABLE reminder_prefs (
  member_id  uuid PRIMARY KEY REFERENCES members (id),
  opted_out  boolean NOT NULL DEFAULT false,
  digest     boolean NOT NULL DEFAULT false,
  send_hour  smallint CHECK (send_hour BETWEEN 0 AND 23),
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

const PREFS = code`
import type { Pool } from "pg";

/** How a member wants their reminders. Fines apply whatever they choose. */
export interface ReminderPrefs {
  /** No reminder letters at all. */
  optedOut: boolean;
  /** One letter a day for every reminder due, not one per loan. */
  digest: boolean;
  /** The UTC hour letters may go out from; null: the library's 9:00. */
  sendHour: number | null;
}

export const DEFAULT_PREFS: ReminderPrefs = { optedOut: false, digest: false, sendHour: null };

/** The library sends no letter before this hour (UTC), whatever a member asks. */
const EARLIEST_HOUR = 9;

/**
 * Preferences from the member's settings form: unknown keys are dropped,
 * a wrong type or an hour outside 0..23 is refused with the field's name.
 */
export function parsePrefs(input: unknown): Partial<ReminderPrefs> {
  if (typeof input !== "object" || input === null) throw new TypeError("preferences: an object");
  const o = input as Record<string, unknown>;
  const out: Partial<ReminderPrefs> = {};
  for (const key of ["optedOut", "digest"] as const) {
    if (o[key] === undefined) continue;
    if (typeof o[key] !== "boolean") throw new TypeError(key + ": true or false");
    out[key] = o[key];
  }
  if (o.sendHour !== undefined) {
    const h = o.sendHour;
    if (h !== null && (typeof h !== "number" || !Number.isInteger(h) || h < 0 || h > 23)) {
      throw new RangeError("sendHour: a whole hour from 0 to 23, or null");
    }
    out.sendHour = h;
  }
  return out;
}

/** Whether a reminder may go out at \`now\` for a member with these preferences. */
export function maySend(prefs: ReminderPrefs, now: Date): boolean {
  if (prefs.optedOut) return false;
  return now.getUTCHours() >= Math.max(EARLIEST_HOUR, prefs.sendHour ?? EARLIEST_HOUR);
}

export class PrefsRepo {
  constructor(private readonly db: Pool) {}

  async get(memberId: string): Promise<ReminderPrefs> {
    const { rows } = await this.db.query("SELECT * FROM reminder_prefs WHERE member_id = $1", [memberId]);
    if (!rows[0]) return DEFAULT_PREFS;
    return { optedOut: rows[0].opted_out, digest: rows[0].digest, sendHour: rows[0].send_hour };
  }

  async set(memberId: string, change: Partial<ReminderPrefs>): Promise<ReminderPrefs> {
    const next = { ...(await this.get(memberId)), ...change };
    await this.db.query(
      "INSERT INTO reminder_prefs (member_id, opted_out, digest, send_hour) VALUES ($1, $2, $3, $4) " +
        "ON CONFLICT (member_id) DO UPDATE SET opted_out = $2, digest = $3, send_hour = $4, updated_at = now()",
      [memberId, next.optedOut, next.digest, next.sendHour],
    );
    return next;
  }
}
`;

const PREFS_TEST = code`
import { describe, expect, it } from "vitest";
import { DEFAULT_PREFS, maySend, parsePrefs } from "./preferences";

const at = (iso: string) => new Date(iso);

describe("parsePrefs", () => {
  it("keeps the known fields and drops the rest", () => {
    expect(parsePrefs({ digest: true, sendHour: 18, theme: "dark" })).toEqual({ digest: true, sendHour: 18 });
  });

  it("takes null for the library's hour", () => {
    expect(parsePrefs({ sendHour: null })).toEqual({ sendHour: null });
  });

  it("refuses a wrong type or hour, naming the field", () => {
    expect(() => parsePrefs({ optedOut: "yes" })).toThrow("optedOut");
    expect(() => parsePrefs({ sendHour: 24 })).toThrow("sendHour");
    expect(() => parsePrefs({ sendHour: 7.5 })).toThrow("sendHour");
    expect(() => parsePrefs("digest")).toThrow();
  });
});

describe("maySend", () => {
  it("sends from 9:00 UTC by default", () => {
    expect(maySend(DEFAULT_PREFS, at("2025-03-06T08:59:00Z"))).toBe(false);
    expect(maySend(DEFAULT_PREFS, at("2025-03-06T09:00:00Z"))).toBe(true);
  });

  it("waits for a later hour a member chose, never sends earlier than 9:00", () => {
    expect(maySend({ ...DEFAULT_PREFS, sendHour: 18 }, at("2025-03-06T12:00:00Z"))).toBe(false);
    expect(maySend({ ...DEFAULT_PREFS, sendHour: 18 }, at("2025-03-06T18:00:00Z"))).toBe(true);
    expect(maySend({ ...DEFAULT_PREFS, sendHour: 6 }, at("2025-03-06T07:00:00Z"))).toBe(false);
  });

  it("never sends to a member who opted out", () => {
    expect(maySend({ ...DEFAULT_PREFS, optedOut: true }, at("2025-03-06T12:00:00Z"))).toBe(false);
  });
});
`;

const SCHEDULER = code`
import pLimit from "p-limit";
import type { Config } from "../config";
import type { FinesRepo } from "../db/fines";
import type { LoansRepo } from "../db/loans";
import type { Book, Loan, Member } from "../db/schema";
import { quoteFine } from "../fines/policy";
import type { LetterSender } from "../mail/transport";
import { reminderAt } from "../util/dates";
import { type DigestItem, digestLetter } from "./digest";
import { maySend, type ReminderPrefs } from "./preferences";
import { type LetterKind, letter } from "./templates";

export interface SchedulerDeps {
  loans: LoansRepo;
  fines: FinesRepo;
  transport: LetterSender;
  book: (id: string) => Promise<Book>;
  member: (id: string) => Promise<Member>;
  prefs: (memberId: string) => Promise<ReminderPrefs>;
  config: Config;
  now?: () => Date;
}

/** The reminder kind for each configured offset: before the due day, after, the last one. */
export function kindsFor(offsets: readonly number[]): Map<number, LetterKind> {
  const sorted = [...offsets].sort((a, b) => a - b);
  const kinds = new Map<number, LetterKind>();
  sorted.forEach((offset, i) => {
    if (offset < 0) kinds.set(offset, "due-soon");
    else if (i === sorted.length - 1) kinds.set(offset, "final");
    else kinds.set(offset, "overdue");
  });
  return kinds;
}

/** The open loans by member, each member's loans in due order. */
function byMember(loans: readonly Loan[]): Map<string, Loan[]> {
  const out = new Map<string, Loan[]>();
  for (const loan of loans) {
    const list = out.get(loan.memberId) ?? [];
    list.push(loan);
    out.set(loan.memberId, list);
  }
  return out;
}

/**
 * One pass over the open loans: sends each reminder whose time has come
 * and that hasn't gone out yet, as the member's preferences say (none,
 * one letter per loan, or one digest). Recording comes first, so two
 * servers running a pass at once send a letter once; a failed send is
 * logged and not retried (the next kind still goes out on its day).
 */
export async function runReminders(deps: SchedulerDeps): Promise<number> {
  const now = deps.now?.() ?? new Date();
  const kinds = kindsFor(deps.config.fines.reminderDays);
  const url = deps.config.publicUrl + "/loans";
  const limit = pLimit(4);
  let sent = 0;
  const send = async (to: string, what: Parameters<LetterSender["sendLetter"]>[1], loans: string[]) => {
    try {
      await deps.transport.sendLetter(to, what);
      sent++;
    } catch (error) {
      console.error("reminder failed", { loans, kind: what.kind, error });
    }
  };
  const remind = async (memberId: string, loans: Loan[]) => {
    const prefs = await deps.prefs(memberId);
    if (!maySend(prefs, now)) return;
    const items: (DigestItem & { loanId: string })[] = [];
    for (const loan of loans) {
      for (const [offset, kind] of kinds) {
        if (reminderAt(loan.dueAt, offset) > now) continue;
        if (!(await deps.fines.recordReminder(loan.id, kind))) continue;
        const book = await deps.book(loan.bookId);
        const fine = quoteFine(loan, book, deps.config.fines, now);
        items.push({ loanId: loan.id, kind, book, loan, fineCents: fine.amountCents });
      }
    }
    if (items.length === 0) return;
    const member = await deps.member(memberId);
    if (prefs.digest && items.length > 1) {
      await send(member.email, digestLetter(member, items, url), items.map((i) => i.loanId));
      return;
    }
    for (const i of items) {
      await send(member.email, letter(i.kind, member, i.book, i.loan, i.fineCents, url), [i.loanId]);
    }
  };
  const members = byMember(await deps.loans.open());
  await Promise.all([...members].map(([memberId, loans]) => limit(() => remind(memberId, loans))));
  return sent;
}

/** Runs a pass every \`everyMs\` (an hour by default); returns a stop function. */
export function startReminders(deps: SchedulerDeps, everyMs = 60 * 60 * 1000): () => void {
  const timer = setInterval(() => {
    runReminders(deps).catch((error) => console.error("reminder pass failed", error));
  }, everyMs);
  return () => clearInterval(timer);
}
`;

const SCHEDULER_TEST = code`
import { describe, expect, it, vi } from "vitest";
import type { Loan } from "../db/schema";
import { DEFAULT_PREFS, type ReminderPrefs } from "./preferences";
import { kindsFor, runReminders, type SchedulerDeps } from "./scheduler";

const day = (s: string) => new Date(s + "T12:00:00Z");

function deps(loans: Loan[], now: string, prefs: ReminderPrefs = DEFAULT_PREFS) {
  const recorded = new Set<string>();
  const sendLetter = vi.fn(async () => {});
  const d = {
    loans: { open: async () => loans },
    fines: {
      recordReminder: async (id: string, kind: string) => {
        const key = id + ":" + kind;
        if (recorded.has(key)) return false;
        recorded.add(key);
        return true;
      },
    },
    transport: { sendLetter },
    book: async () => ({ id: "b", title: "Dune", author: "", isbn: null, replacementCents: 2499 }),
    member: async () => ({ id: "m", name: "Ada", email: "ada@example.com", joinedAt: day("2024-01-01") }),
    prefs: async () => prefs,
    config: {
      publicUrl: "https://lendly.example",
      fines: { centsPerDay: 25, graceDays: 2, capCents: 1000, reminderDays: [-2, 1, 7] },
    },
    now: () => day(now),
  } as unknown as SchedulerDeps;
  return { d, sendLetter, recorded };
}

const loan = (dueAt: string, memberId = "m"): Loan => ({
  id: "loan-" + dueAt,
  bookId: "b",
  memberId,
  borrowedAt: day("2025-02-01"),
  dueAt: day(dueAt),
  returnedAt: null,
});

describe("kindsFor", () => {
  it("calls offsets before the due day due-soon and the last one final", () => {
    expect([...kindsFor([7, -2, 1])]).toEqual([
      [-2, "due-soon"],
      [1, "overdue"],
      [7, "final"],
    ]);
  });
});

describe("runReminders", () => {
  it("sends each reminder whose day has come, once", async () => {
    const { d, sendLetter } = deps([loan("2025-03-05")], "2025-03-06");
    expect(await runReminders(d)).toBe(2);
    expect(await runReminders(d)).toBe(0);
    expect(sendLetter.mock.calls.map(([, l]) => l.kind)).toEqual(["due-soon", "overdue"]);
  });

  it("sends nothing before 9:00 on a reminder's day", async () => {
    const { d, sendLetter } = deps([loan("2025-03-05")], "2025-03-03");
    (d as { now: () => Date }).now = () => new Date("2025-03-03T08:59:00Z");
    expect(await runReminders(d)).toBe(0);
    expect(sendLetter).not.toHaveBeenCalled();
  });

  it("goes on after a failed send", async () => {
    const { d, sendLetter } = deps([loan("2025-03-05"), loan("2025-03-06")], "2025-03-08");
    sendLetter.mockRejectedValueOnce(new Error("smtp down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runReminders(d)).toBe(3);
  });

  it("sends a member who opted out nothing, and records nothing for later", async () => {
    const { d, sendLetter, recorded } = deps([loan("2025-03-05")], "2025-03-06", { ...DEFAULT_PREFS, optedOut: true });
    expect(await runReminders(d)).toBe(0);
    expect(sendLetter).not.toHaveBeenCalled();
    expect(recorded.size).toBe(0);
  });

  it("sends one digest for a member who asked for one", async () => {
    const { d, sendLetter } = deps([loan("2025-03-05"), loan("2025-03-06")], "2025-03-08", { ...DEFAULT_PREFS, digest: true });
    expect(await runReminders(d)).toBe(1);
    expect(sendLetter.mock.calls[0]?.[1].kind).toBe("digest");
  });

  it("holds letters until the hour a member chose", async () => {
    const { d, sendLetter } = deps([loan("2025-03-05")], "2025-03-06", { ...DEFAULT_PREFS, sendHour: 18 });
    expect(await runReminders(d)).toBe(0);
    (d as { now: () => Date }).now = () => new Date("2025-03-06T18:00:00Z");
    expect(await runReminders(d)).toBe(2);
    expect(sendLetter).toHaveBeenCalledTimes(2);
  });
});
`;

// ---- the API -------------------------------------------------------------

const BOOKS_ROUTES = code`
import { Router } from 'express';
import type { Pool } from 'pg';

export function bookRoutes(db: Pool): Router {
  const r = Router();

  r.get('/books', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const { rows } = q
      ? await db.query(
          'SELECT * FROM books WHERE title ILIKE $1 OR author ILIKE $1 ORDER BY title LIMIT 50',
          ['%' + q + '%'],
        )
      : await db.query('SELECT * FROM books ORDER BY title LIMIT 50');
    res.json(rows);
  });

  r.get('/books/:id', async (req, res) => {
    const { rows } = await db.query('SELECT * FROM books WHERE id = $1', [req.params.id]);
    if (!rows[0]) {
      res.status(404).json({ error: 'no such book' });
      return;
    }
    res.json(rows[0]);
  });

  r.post('/books', async (req, res) => {
    const { title, author, isbn } = req.body ?? {};
    if (typeof title !== 'string' || typeof author !== 'string') {
      res.status(400).json({ error: 'title and author are required' });
      return;
    }
    const { rows } = await db.query(
      'INSERT INTO books (title, author, isbn) VALUES ($1, $2, $3) RETURNING *',
      [title, author, typeof isbn === 'string' ? isbn : null],
    );
    res.status(201).json(rows[0]);
  });

  r.delete('/books/:id', async (req, res) => {
    const { rows } = await db.query(
      'SELECT 1 FROM loans WHERE book_id = $1 AND returned_at IS NULL',
      [req.params.id],
    );
    if (rows.length > 0) {
      res.status(409).json({ error: 'the book is on loan' });
      return;
    }
    await db.query('DELETE FROM books WHERE id = $1', [req.params.id]);
    res.status(204).end();
  });

  return r;
}
`;

const loanRoutes = (fines: boolean) => code`
import { Router } from "express";
import type { Pool } from "pg";
${fines ? 'import type { Config } from "../../config";\nimport { FinesRepo } from "../../db/fines";\n' : ""}import { LoansRepo } from "../../db/loans";
${fines ? 'import { quoteFine } from "../../fines/policy";\n' : ""}
export function loanRoutes(db: Pool${fines ? ', rules: Config["fines"]' : ""}): Router {
  const r = Router();
  const loans = new LoansRepo(db);
${fines ? "  const fines = new FinesRepo(db);\n" : ""}
  r.get("/members/:id/loans", async (req, res) => {
    res.json(await loans.openFor(req.params.id));
  });

  r.post("/loans/:id/return", async (req, res) => {
    const loan = await loans.find(req.params.id);
    if (!loan) {
      res.status(404).json({ error: "no such loan" });
      return;
    }
    if (loan.returnedAt) {
      res.status(409).json({ error: "already returned" });
      return;
    }
    const returned = await loans.markReturned(loan.id, new Date());
${fines ? LOAN_RETURN_FINE : "    res.json(returned);\n"}  });

  return r;
}
`;

const LOAN_RETURN_FINE = code`
    const { rows } = await db.query("SELECT replacement_cents FROM books WHERE id = $1", [loan.bookId]);
    const quote = quoteFine(returned, { replacementCents: rows[0].replacement_cents }, rules, new Date());
    const fine = await fines.charge({
      loanId: loan.id,
      memberId: loan.memberId,
      amountCents: quote.amountCents,
      reason: "late",
    });
    res.json({ ...returned, fine });
`;

const FINES_ROUTES = code`
import { Router } from "express";
import type { Pool } from "pg";
import type { Config } from "../../config";
import { FinesRepo } from "../../db/fines";
import { LoansRepo } from "../../db/loans";
import { blocksBorrowing, quoteFine } from "../../fines/policy";
import { sumCents } from "../../util/money";

/**
 * Fines for the desk and for members: what a member owes (charged fines
 * and what their open loans would cost today), paying and waiving. Only
 * the desk waives; \`req.staff\` is set by the auth middleware.
 */
export function fineRoutes(db: Pool, rules: Config["fines"]): Router {
  const r = Router();
  const fines = new FinesRepo(db);
  const loans = new LoansRepo(db);

  r.get("/members/:id/fines", async (req, res) => {
    const memberId = req.params.id;
    const charged = await fines.unpaidFor(memberId);
    const open = await loans.openFor(memberId);
    const { rows: books } = await db.query(
      "SELECT id, replacement_cents FROM books WHERE id = ANY($1)",
      [open.map((l) => l.bookId)],
    );
    const cost = new Map(books.map((b) => [b.id as string, b.replacement_cents as number]));
    const accruing = open
      .map((loan) => ({
        loanId: loan.id,
        ...quoteFine(loan, { replacementCents: cost.get(loan.bookId) ?? 0 }, rules, new Date()),
      }))
      .filter((q) => q.amountCents > 0);
    const owedCents = sumCents(charged.map((f) => f.amountCents));
    res.json({
      charged,
      accruing,
      owedCents,
      blocked: blocksBorrowing(owedCents, rules),
    });
  });

  r.post("/fines/:id/pay", async (req, res) => {
    const fine = await fines.pay(req.params.id, new Date());
    if (!fine) {
      res.status(409).json({ error: "not payable: paid, waived or unknown" });
      return;
    }
    res.json(fine);
  });

  r.post("/fines/:id/waive", async (req, res) => {
    const staff = (req as { staff?: string }).staff;
    if (!staff) {
      res.status(403).json({ error: "only the desk can waive a fine" });
      return;
    }
    const fine = await fines.waive(req.params.id, staff);
    if (!fine) {
      res.status(409).json({ error: "not waivable: paid or unknown" });
      return;
    }
    res.json(fine);
  });

  return r;
}
`;

const FINES_ROUTES_TEST = code`
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { testApp } from "../../../test/app";

describe("fine routes", () => {
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeEach(async () => {
    app = await testApp({ today: "2025-03-20" });
  });

  it("lists charged fines and what open loans are accruing", async () => {
    const member = await app.seed.member();
    await app.seed.loan({ member, due: "2025-03-10" });
    await app.seed.fine({ member, amountCents: 300 });
    const res = await request(app.server).get("/api/members/" + member.id + "/fines");
    expect(res.status).toBe(200);
    expect(res.body.owedCents).toBe(300);
    expect(res.body.accruing).toEqual([expect.objectContaining({ days: 8, amountCents: 200 })]);
    expect(res.body.blocked).toBe(false);
  });

  it("blocks borrowing from the cap on", async () => {
    const member = await app.seed.member();
    await app.seed.fine({ member, amountCents: 1000 });
    const res = await request(app.server).get("/api/members/" + member.id + "/fines");
    expect(res.body.blocked).toBe(true);
  });

  it("pays a fine once", async () => {
    const member = await app.seed.member();
    const fine = await app.seed.fine({ member, amountCents: 300 });
    expect((await request(app.server).post("/api/fines/" + fine.id + "/pay")).status).toBe(200);
    expect((await request(app.server).post("/api/fines/" + fine.id + "/pay")).status).toBe(409);
  });

  it("lets only the desk waive", async () => {
    const member = await app.seed.member();
    const fine = await app.seed.fine({ member, amountCents: 300 });
    expect((await request(app.server).post("/api/fines/" + fine.id + "/waive")).status).toBe(403);
    const res = await request(app.server)
      .post("/api/fines/" + fine.id + "/waive")
      .set("authorization", "Bearer " + app.deskToken);
    expect(res.status).toBe(200);
    expect(res.body.waivedBy).toBe("desk:test");
  });

  it("charges a late return when the book comes back", async () => {
    const member = await app.seed.member();
    const loan = await app.seed.loan({ member, due: "2025-03-14" });
    const res = await request(app.server).post("/api/loans/" + loan.id + "/return");
    expect(res.body.fine).toMatchObject({ amountCents: 125, reason: "late" });
  });
});
`;

const server = (fines: boolean) => code`
import express from "express";
import { Pool } from "pg";
import { loadConfig } from "../config";
${fines ? 'import { FinesRepo } from "../db/fines";\nimport { LoansRepo } from "../db/loans";\nimport { OutboxTransport } from "../mail/outbox";\nimport { Transport } from "../mail/transport";\nimport { PrefsRepo } from "../reminders/preferences";\nimport { startReminders } from "../reminders/scheduler";\n' : ""}import { auth } from "./auth";
import { bookRoutes } from "./routes/books";
${fines ? 'import { fineRoutes } from "./routes/fines";\n' : ""}import { loanRoutes } from "./routes/loans";

const config = loadConfig();
const db = new Pool({ connectionString: config.databaseUrl });
const app = express();

app.use(express.json());
app.use(auth);
app.use("/api", bookRoutes(db));
app.use("/api", loanRoutes(db${fines ? ", config.fines" : ""}));
${fines ? SERVER_FINES : ""}
app.listen(config.port, () => {
  console.log("lendly on " + config.publicUrl);
});
`;

const SERVER_FINES = code`
app.use("/api", fineRoutes(db, config.fines));

const prefs = new PrefsRepo(db);

startReminders({
  loans: new LoansRepo(db),
  fines: new FinesRepo(db),
  transport: config.mail.host === "outbox" ? new OutboxTransport("outbox") : new Transport(config.mail),
  book: async (id) => (await db.query("SELECT * FROM books WHERE id = $1", [id])).rows[0],
  member: async (id) => (await db.query("SELECT * FROM members WHERE id = $1", [id])).rows[0],
  prefs: (memberId) => prefs.get(memberId),
  config,
});
`;

// ---- the web page --------------------------------------------------------

const webApi = (fines: boolean) => code`
import type { Fine, Loan } from "../db/schema";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch("/api" + path, {
    ...init,
    headers: { "content-type": "application/json" },
  });
  if (!res.ok) throw new Error((await res.json()).error ?? "request failed");
  return res.json();
}

export const getLoans = (memberId: string) => call<Loan[]>("/members/" + memberId + "/loans");

export const returnLoan = (loanId: string) => call<Loan>("/loans/" + loanId + "/return", { method: "POST" });
${fines ? WEB_API_FINES : ""}`;

const WEB_API_FINES = code`

export interface MemberFines {
  charged: Fine[];
  accruing: { loanId: string; amountCents: number; days: number; capped: boolean; lost: boolean }[];
  owedCents: number;
  blocked: boolean;
}

export const getFines = (memberId: string) => call<MemberFines>("/members/" + memberId + "/fines");

export const payFine = (fineId: string) => call<Fine>("/fines/" + fineId + "/pay", { method: "POST" });
`;

const loanList = (fines: boolean) => code`
import { useEffect, useState } from "react";
import type { Loan } from "../db/schema";
import { formatDay } from "../util/dates";
${fines ? 'import { formatCents } from "../util/money";\n' : ""}import { getLoans, returnLoan${fines ? ", type MemberFines" : ""} } from "./api";

export function LoanList({ memberId${fines ? ", fines" : ""} }: { memberId: string${fines ? "; fines: MemberFines | null" : ""} }) {
  const [loans, setLoans] = useState<Loan[] | null>(null);

  useEffect(() => {
    getLoans(memberId).then(setLoans);
  }, [memberId]);

  if (loans === null) return <p aria-busy="true">Loading loans…</p>;
  if (loans.length === 0) return <p>No books on loan.</p>;

  return (
    <ul className="loans">
      {loans.map((loan) => {
${fines ? LOAN_LIST_ACCRUING : ""}        return (
          <li key={loan.id}>
            <span className="due">Due {formatDay(loan.dueAt)}</span>
${fines ? LOAN_LIST_BADGE : ""}            <button
              type="button"
              onClick={async () => {
                await returnLoan(loan.id);
                setLoans(loans.filter((l) => l.id !== loan.id));
              }}
            >
              Return
            </button>
          </li>
        );
      })}
    </ul>
  );
}
`;

const LOAN_LIST_ACCRUING = code`
        const accruing = fines?.accruing.find((a) => a.loanId === loan.id);
`;

const LOAN_LIST_BADGE = code`
            {accruing && (
              <span className={accruing.lost ? "badge lost" : "badge overdue"}>
                {accruing.lost ? "Lost" : accruing.days + " days late"} · {formatCents(accruing.amountCents)}
              </span>
            )}
`;

const bookCard = (moneyPath: string) => code`
import type { Book } from "../db/schema";
import { formatCents } from "${moneyPath}";

export function BookCard({ book, onBorrow }: { book: Book; onBorrow?: () => void }) {
  return (
    <article className="book">
      <h3>{book.title}</h3>
      <p className="author">{book.author}</p>
      {book.isbn && <p className="isbn">ISBN {book.isbn}</p>}
      <p className="replacement">Replacement cost {formatCents(book.replacementCents)}</p>
      {onBorrow && (
        <button type="button" onClick={onBorrow}>
          Borrow
        </button>
      )}
    </article>
  );
}
`;

const FINES_PANEL = code`
import { useEffect, useState } from "react";
import { formatCents } from "../util/money";
import { getFines, type MemberFines, payFine } from "./api";
import { LoanList } from "./LoanList";

/**
 * A member's page: what they owe (charged fines they can pay here), what
 * their open loans are accruing, and the loans themselves. A member at the
 * cap sees why they can't borrow.
 */
export function MemberPage({ memberId }: { memberId: string }) {
  const [fines, setFines] = useState<MemberFines | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    getFines(memberId).then(setFines, (e: Error) => setError(e.message));
  };
  useEffect(load, [memberId]);

  return (
    <main>
      <FinesPanel fines={fines} error={error} onPay={async (id) => {
        await payFine(id);
        load();
      }} />
      <LoanList memberId={memberId} fines={fines} />
    </main>
  );
}

export function FinesPanel({
  fines,
  error,
  onPay,
}: {
  fines: MemberFines | null;
  error: string | null;
  onPay: (fineId: string) => Promise<void>;
}) {
  if (error) return <p role="alert">Fines couldn't be loaded: {error}</p>;
  if (fines === null) return <p aria-busy="true">Loading fines…</p>;
  const accruingCents = fines.accruing.reduce((sum, a) => sum + a.amountCents, 0);
  if (fines.charged.length === 0 && accruingCents === 0) return null;

  return (
    <section className="fines" aria-label="Fines">
      <h2>You owe {formatCents(fines.owedCents)}</h2>
      {fines.blocked && (
        <p className="blocked">Pay what you owe to borrow again.</p>
      )}
      {fines.charged.length > 0 && (
        <ul>
          {fines.charged.map((fine) => (
            <li key={fine.id}>
              {fine.reason === "lost" ? "Lost book" : "Late return"} · {formatCents(fine.amountCents)}
              <button type="button" onClick={() => onPay(fine.id)}>
                Pay
              </button>
            </li>
          ))}
        </ul>
      )}
      {accruingCents > 0 && (
        <p className="accruing">
          Your late books add {formatCents(accruingCents)} if you bring them back today.
        </p>
      )}
    </section>
  );
}
`;

const DOCS = code`
# Fines and reminders

Lendly charges a fine for a book that comes back late, and emails members
before and after a book is due.

## Fines

- **Grace days:** nothing is charged until a loan is more than
  \`FINE_GRACE_DAYS\` (2) days late. After that, every late day counts,
  the grace days too.
- **Rate:** \`FINE_CENTS_PER_DAY\` (25 cents) a day; Sundays don't count.
- **Cap:** a fine stops at \`FINE_CAP_CENTS\` ($10). A member who owes that
  much can't borrow until they pay.
- **Lost:** a book 60 days late is charged at its replacement cost
  instead of the late fine.

A fine is charged when the book comes back. Until then the member's page
shows what it would be today. The desk can waive a fine; a member can pay
one from their page.

## Reminders

\`REMINDER_DAYS\` (\`-2,1,7\`) lists when letters go out, in days from the due
day: 2 days before ("due soon"), the day after ("overdue") and a week
after ("final notice"). Each goes out once, at 9:00 UTC, however many
servers run.
`;

// ---- the PR --------------------------------------------------------------

const BODY = `**A large mixed PR, worth reading in chapters: subchapters, cut files, tests beside their code, Housekeeping last.**

35 files, about 1,400 changed lines. One feature, overdue fines and email reminders for a library's loans, cut across every layer, plus the noise a real PR carries:

| Layer | Files |
| --- | --- |
| Database | \`migrations/0004_fines.sql\`, \`src/db/schema.ts\`, \`src/db/fines.ts\` and its test |
| Fine rules | \`src/fines/policy.ts\` and its test, \`daysOverdue\` in \`src/util/dates.ts\`, the fines block of \`src/config.ts\` |
| Reminders (about 670 lines) | Scheduling: \`src/reminders/scheduler.ts\`, \`preferences.ts\` (opt out, digest, send hour) and \`migrations/0005_reminder_prefs.sql\`, \`reminderAt\` in \`src/util/dates.ts\`. Letters: \`templates.ts\`, \`digest.ts\`. Mail: \`src/mail/transport.ts\` (retries), \`outbox.ts\` (development). Each with its test. |
| API | \`src/api/routes/fines.ts\` and its test, \`routes/loans.ts\` (a late return is charged), \`server.ts\` |
| Web | \`src/web/FinesPanel.tsx\`, \`LoanList.tsx\`, \`api.ts\` |
| Docs | \`docs/fines.md\` |
| Noise | \`pnpm-lock.yaml\` regenerated, \`package.json\`, \`src/lib/money.ts\` renamed to \`src/util/money.ts\` (and \`BookCard.tsx\`'s import), single to double quotes in \`routes/books.ts\` and the rest of \`src/config.ts\` |

**What to ask:** Overview → **Split into chapters**, and send "Split this PR into chapters." as it stands. A split this size takes your agent several minutes; the strip shows the chapters as they land, and Unplaced what's left.

**What to look at after** (the chapters and their titles are your agent's; this is what a good split shows)

| Where | What a good split shows |
| --- | --- |
| Overview → How to read it | An overview, the flow with each step's chapter number, and 4 to 6 chapters with lines and progress; **Start with chapter 1**. |
| The strip | One item per chapter, **Housekeeping** last with no number, no **Unplaced** once the agent is done. |
| Subchapters | Likely in the reminders' chapter, the only one past the guide's 600 lines: sections such as scheduling, letters and mail, each under its own card on the chapter's page. The smaller chapters stay whole. |
| Tests | Each test file in the chapter of the code it tests, with the flask. |
| Cut files | \`src/util/dates.ts\` (and \`dates.test.ts\`): the scissors chip names its other chapter, and the lines that belong there are one row ("N lines in 3 ›") that opens it. \`src/config.ts\` likewise, between the fines and Housekeeping. |
| Housekeeping | Last, one subchapter per kind of edit (lockfile, rename, formatting), each in the closed view: files folded, a tick per file. |
| All | Unchanged: every file by folder with its chapter's chip on the header (a cut file's header lists its chapters, and its runs carry their own chips), the same count as before the split. |

Built with \`pnpm gallery-case chapters-mixed\` (carbonless, \`scripts/gallery/cases/chapters-mixed.ts\`).

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`;

export default defineCase({
	name: "chapters-mixed",
	title:
		"chapters-mixed: a large PR across every layer, worth reading in chapters",
	readme:
		"Chapters for a large mixed PR (CAR-540): overdue fines and reminders (about 1,400 lines; the reminders alone about 670, in three parts) across the database, rules, reminders, API and web, each with tests, plus a regenerated lockfile, a rename and quote-only formatting. Split it with your agent: likely subchapters in the reminders, tests beside their code, cut files with scissors (`dates.ts`, `config.ts`), Housekeeping last in the closed view, All unchanged.",
	base: {
		message: "lendly: books, members and loans",
		files: {
			"package.json": packageJson(DEPS_BASE),
			"pnpm-lock.yaml": lockfile(LOCK_BASE, DEPS_BASE),
			"src/config.ts": config(""),
			"src/db/schema.ts": schema(false),
			"src/db/loans.ts": LOANS_REPO,
			"src/lib/money.ts": MONEY,
			"src/util/dates.ts": dates(false, false),
			"src/mail/transport.ts": TRANSPORT_BASE,
			"src/api/server.ts": server(false),
			"src/api/routes/books.ts": BOOKS_ROUTES,
			"src/api/routes/loans.ts": loanRoutes(false),
			"src/web/api.ts": webApi(false),
			"src/web/LoanList.tsx": loanList(false),
			"src/web/BookCard.tsx": bookCard("../lib/money"),
		},
	},
	patchsets: [
		{
			message: "Overdue fines and email reminders",
			files: {
				"package.json": packageJson(DEPS_AFTER),
				"pnpm-lock.yaml": lockfile(LOCK_AFTER, DEPS_AFTER),
				"src/config.ts": doubleQuotes(config(FINES_CONFIG)),
				"migrations/0004_fines.sql": MIGRATION,
				"src/db/schema.ts": schema(true),
				"src/db/fines.ts": FINES_REPO,
				"src/db/fines.test.ts": FINES_REPO_TEST,
				"src/lib/money.ts": null,
				"src/util/money.ts": MONEY,
				"src/util/dates.ts": dates(true, true),
				"src/util/dates.test.ts": DATES_TEST,
				"src/fines/policy.ts": POLICY,
				"src/fines/policy.test.ts": POLICY_TEST,
				"src/reminders/scheduler.ts": SCHEDULER,
				"src/reminders/scheduler.test.ts": SCHEDULER_TEST,
				"src/reminders/templates.ts": TEMPLATES,
				"src/reminders/templates.test.ts": TEMPLATES_TEST,
				"src/mail/transport.ts": TRANSPORT_AFTER,
				"src/mail/transport.test.ts": TRANSPORT_TEST,
				"src/mail/outbox.ts": OUTBOX,
				"src/mail/outbox.test.ts": OUTBOX_TEST,
				"src/reminders/digest.ts": DIGEST,
				"src/reminders/digest.test.ts": DIGEST_TEST,
				"src/reminders/preferences.ts": PREFS,
				"src/reminders/preferences.test.ts": PREFS_TEST,
				"migrations/0005_reminder_prefs.sql": PREFS_MIGRATION,
				"src/api/server.ts": server(true),
				"src/api/routes/books.ts": doubleQuotes(BOOKS_ROUTES),
				"src/api/routes/loans.ts": loanRoutes(true),
				"src/api/routes/fines.ts": FINES_ROUTES,
				"src/api/routes/fines.test.ts": FINES_ROUTES_TEST,
				"src/web/api.ts": webApi(true),
				"src/web/LoanList.tsx": loanList(true),
				"src/web/FinesPanel.tsx": FINES_PANEL,
				"src/web/BookCard.tsx": bookCard("../util/money"),
				"docs/fines.md": DOCS,
			},
		},
	],
	body: BODY,
});
