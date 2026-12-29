import type { MethodStats, RepeatTotals } from "./instrument.js";

export interface StatementResult {
  sql: string;
  methods: string[];
  /** Per repeat. */
  calls: number;
  rows: number;
  totalMs: number;
  prepares: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
}

export interface WorkloadResult {
  workload: string;
  repeats: RepeatTotals[];
  statements: StatementResult[];
  /** Per repeat. */
  methods: Record<string, MethodStats>;
  counters: Record<string, number>;
  instructions?: number;
  fsync?: { calls: number; ms: number; mainThreadCalls: number; mainThreadMs: number };
}

export interface Report {
  checkout: string;
  revision: string;
  runtime: string;
  size: string;
  seed: number;
  rows: number;
  bytes: number;
  loadAverage: number;
  workloads: WorkloadResult[];
}

export function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
}

const median = (values: readonly number[]) => quantile(values, 0.5);
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
const fixed = (value: number, digits = 1) => value.toFixed(digits);
const percent = (part: number, whole: number) => `${fixed(whole ? (100 * part) / whole : 0)}%`;

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows
    .map((row) =>
      row
        .map((cell, column) => (column === row.length - 1 ? cell : cell.padStart(widths[column]!)))
        .join("  "),
    )
    .join("\n");
}

function describe(sql: string, methods: readonly string[]): string {
  const short = sql.length > 110 ? `${sql.slice(0, 107)}...` : sql;
  const more = methods.length > 3 ? ` +${methods.length - 3}` : "";
  return methods.length ? `[${methods.slice(0, 3).join(" ")}${more}] ${short}` : short;
}

/** The same statement in several workloads is one row. */
export function combineStatements(workloads: readonly WorkloadResult[]) {
  const combined = new Map<
    string,
    { sql: string; methods: Set<string>; calls: number; rows: number; totalMs: number }
  >();
  for (const workload of workloads) {
    for (const statement of workload.statements) {
      const entry = combined.get(statement.sql) ?? {
        sql: statement.sql,
        methods: new Set<string>(),
        calls: 0,
        rows: 0,
        totalMs: 0,
      };
      entry.calls += statement.calls;
      entry.rows += statement.rows;
      entry.totalMs += statement.totalMs;
      for (const method of statement.methods) entry.methods.add(method);
      combined.set(statement.sql, entry);
    }
  }
  return [...combined.values()].sort((a, b) => b.totalMs - a.totalMs);
}

function statementTable(
  statements: {
    sql: string;
    methods: Iterable<string>;
    calls: number;
    rows: number;
    totalMs: number;
    p50Ms?: number;
    p95Ms?: number;
  }[],
  dbMs: number,
  limit: number,
): string {
  const header = ["#", "total ms", "share", "calls", "rows", "mean us", "p50 us", "p95 us", "sql"];
  const rows = statements
    .slice(0, limit)
    .map((statement, index) => [
      String(index + 1),
      fixed(statement.totalMs, 2),
      percent(statement.totalMs, dbMs),
      fixed(statement.calls, 0),
      fixed(statement.rows, 0),
      fixed((1000 * statement.totalMs) / (statement.calls || 1)),
      statement.p50Ms === undefined ? "-" : fixed(1000 * statement.p50Ms),
      statement.p95Ms === undefined ? "-" : fixed(1000 * statement.p95Ms),
      describe(statement.sql, [...statement.methods]),
    ]);
  return table([header, ...rows]);
}

function spread(repeats: readonly RepeatTotals[], key: keyof RepeatTotals): string {
  const values = repeats.map((repeat) => repeat[key]);
  return `${fixed(median(values))} [${fixed(Math.min(...values))}..${fixed(Math.max(...values))}] iqr ${fixed(quantile(values, 0.75) - quantile(values, 0.25))}`;
}

export function format(report: Report): string {
  const out = [
    `${report.size} seed ${report.seed}: ${report.rows} timeline rows, ${fixed(report.bytes / 1e6, 0)} MB`,
    `${report.runtime}, ${report.checkout} at ${report.revision}, load average ${fixed(report.loadAverage)}`,
    "Times are per repeat, in ms: median [min..max].",
  ];
  const summary = [["workload", "db ms", "wall ms", "begin/commit", "store js ms", "Minstr:u"]];
  for (const workload of report.workloads) {
    const { repeats } = workload;
    summary.push([
      workload.workload,
      spread(repeats, "dbMs"),
      spread(repeats, "wallMs"),
      percent(
        sum(repeats.map((repeat) => repeat.transactionMs)),
        sum(repeats.map((repeat) => repeat.dbMs)),
      ),
      fixed(median(repeats.map((repeat) => repeat.storeJsMs))),
      workload.instructions === undefined ? "-" : fixed(workload.instructions / 1e6, 0),
    ]);
  }
  out.push("", table(summary));

  out.push("", "Share of wall time (means):");
  const split = [
    [
      "workload",
      "sql",
      "begin/commit",
      "store json",
      "store zod",
      "store other",
      "other json",
      "rest",
    ],
  ];
  for (const workload of report.workloads) {
    const total = (key: keyof RepeatTotals) => sum(workload.repeats.map((repeat) => repeat[key]));
    const wall = total("wallMs");
    const storeOther = total("storeJsMs") - total("storeJsonMs") - total("storeZodMs");
    split.push([
      workload.workload,
      percent(total("statementMs"), wall),
      percent(total("transactionMs"), wall),
      percent(total("storeJsonMs"), wall),
      percent(total("storeZodMs"), wall),
      percent(storeOther, wall),
      percent(total("outsideJsonMs"), wall),
      percent(wall - total("dbMs") - total("storeJsMs") - total("outsideJsonMs"), wall),
    ]);
  }
  out.push(table(split));

  for (const workload of report.workloads) {
    const dbMs = sum(workload.repeats.map((repeat) => repeat.dbMs)) / workload.repeats.length;
    const mean = (key: keyof RepeatTotals) =>
      sum(workload.repeats.map((repeat) => repeat[key])) / workload.repeats.length;
    out.push(
      "",
      `== ${workload.workload}: ${Object.entries(workload.counters)
        .map(([name, value]) => `${fixed(value, 0)} ${name}`)
        .join(", ")}`,
      `${fixed(mean("statements"), 0)} statements, ${fixed(mean("readTransactions"), 0)} read and ${fixed(mean("writeTransactions"), 0)} write transactions per repeat`,
    );
    if (workload.fsync) {
      out.push(
        `fsync/fdatasync per repeat: ${fixed(workload.fsync.calls)} (${fixed(workload.fsync.ms)} ms under strace), of which on the main thread ${fixed(workload.fsync.mainThreadCalls)} (${fixed(workload.fsync.mainThreadMs)} ms)`,
      );
    }
    out.push(statementTable(workload.statements, dbMs, 8));
  }

  const combined = combineStatements(report.workloads);
  const combinedDb = sum(combined.map((statement) => statement.totalMs));
  out.push(
    "",
    `== combined: one repeat of each workload, ${fixed(combinedDb)} ms of database time`,
    statementTable(combined, combinedDb, 15),
  );
  return out.join("\n");
}

export function compare(before: Report, after: Report): string {
  const change = (a: number, b: number) =>
    a ? `${b >= a ? "+" : ""}${fixed((100 * (b - a)) / a)}%` : "new";
  const rows = [["before", "after", "change", "measure"]];
  const add = (name: string, a: number, b: number, digits = 1) =>
    rows.push([fixed(a, digits), fixed(b, digits), change(a, b), name]);
  for (const next of after.workloads) {
    const previous = before.workloads.find((workload) => workload.workload === next.workload);
    if (!previous) continue;
    for (const key of ["dbMs", "wallMs"] as const) {
      add(
        `${next.workload} ${key}`,
        median(previous.repeats.map((repeat) => repeat[key])),
        median(next.repeats.map((repeat) => repeat[key])),
      );
    }
    add(
      `${next.workload} statements`,
      median(previous.repeats.map((repeat) => repeat.statements)),
      median(next.repeats.map((repeat) => repeat.statements)),
      0,
    );
    if (previous.instructions !== undefined && next.instructions !== undefined) {
      add(`${next.workload} Minstr:u`, previous.instructions / 1e6, next.instructions / 1e6, 0);
    }
  }
  const old = new Map(combineStatements(before.workloads).map((s) => [s.sql, s]));
  const fresh = new Map(combineStatements(after.workloads).map((s) => [s.sql, s]));
  const ranked = [...new Set([...old.keys(), ...fresh.keys()])]
    .map((sql) => ({
      sql,
      methods: (old.get(sql) ?? fresh.get(sql))!.methods,
      a: old.get(sql)?.totalMs ?? 0,
      b: fresh.get(sql)?.totalMs ?? 0,
    }))
    .sort((left, right) => Math.max(right.a, right.b) - Math.max(left.a, left.b))
    .slice(0, 20);
  for (const statement of ranked) {
    add(describe(statement.sql, [...statement.methods]), statement.a, statement.b, 2);
  }
  const warning =
    before.size !== after.size || before.seed !== after.seed
      ? "WARNING: the reports use different datasets\n"
      : "";
  return `${warning}${table(rows)}`;
}
