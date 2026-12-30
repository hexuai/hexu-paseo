/**
 * Times SQL at the node:sqlite boundary and the JavaScript inside store methods around it, without
 * editing production code. Only SQL text is recorded, never bound values. Checkpoints run by the
 * WAL worker thread are on another thread and are not seen.
 */
import type { Target } from "./target.js";

export interface StatementStats {
  calls: number;
  rows: number;
  totalMs: number;
  prepareMs: number;
  prepares: number;
  durations: number[];
  methods: Set<string>;
}

export interface MethodStats {
  calls: number;
  totalMs: number;
  sqlMs: number;
  jsonMs: number;
  zodMs: number;
}

export interface RepeatTotals {
  wallMs: number;
  /** Statements, BEGIN, COMMIT and prepare. */
  dbMs: number;
  statementMs: number;
  transactionMs: number;
  storeJsMs: number;
  storeJsonMs: number;
  storeZodMs: number;
  outsideJsonMs: number;
  readTransactions: number;
  writeTransactions: number;
  statements: number;
}

interface Running {
  dbMs: number;
  jsonMs: number;
  zodMs: number;
}

export class Collector {
  active = false;
  readonly statements = new Map<string, StatementStats>();
  readonly methods = new Map<string, MethodStats>();
  readonly repeats: RepeatTotals[] = [];
  private current!: RepeatTotals;
  private readonly running: Running = { dbMs: 0, jsonMs: 0, zodMs: 0 };
  private method: string | null = null;
  private writing = false;

  begin(): void {
    this.current = {
      wallMs: 0,
      dbMs: 0,
      statementMs: 0,
      transactionMs: 0,
      storeJsMs: 0,
      storeJsonMs: 0,
      storeZodMs: 0,
      outsideJsonMs: 0,
      readTransactions: 0,
      writeTransactions: 0,
      statements: 0,
    };
    this.active = true;
  }

  end(wallMs: number): void {
    this.active = false;
    this.current.wallMs = wallMs;
    this.repeats.push(this.current);
  }

  private stats(label: string): StatementStats {
    let stats = this.statements.get(label);
    if (!stats) {
      stats = {
        calls: 0,
        rows: 0,
        totalMs: 0,
        prepareMs: 0,
        prepares: 0,
        durations: [],
        methods: new Set(),
      };
      this.statements.set(label, stats);
    }
    if (this.method) stats.methods.add(this.method);
    return stats;
  }

  prepared(label: string, ms: number): void {
    const stats = this.stats(label);
    stats.prepares++;
    stats.prepareMs += ms;
    stats.totalMs += ms;
    this.current.statementMs += ms;
    this.current.dbMs += ms;
    this.running.dbMs += ms;
  }

  executed(label: string, ms: number, rows: number): void {
    const stats = this.stats(label);
    stats.calls++;
    stats.rows += rows;
    stats.totalMs += ms;
    stats.durations.push(ms);
    this.current.statementMs += ms;
    this.current.statements++;
    this.current.dbMs += ms;
    this.running.dbMs += ms;
  }

  /** `exec`: transaction control, or schema and pragma statements. */
  execed(sql: string, ms: number): void {
    const verb = sql.split(" ", 1)[0]!.toUpperCase();
    let label = sql.replace(/paseo_\d+/g, "paseo_N").slice(0, 80);
    if (verb === "BEGIN") {
      this.writing = sql.includes("IMMEDIATE");
      if (this.writing) this.current.writeTransactions++;
      else this.current.readTransactions++;
    }
    if (verb === "COMMIT") label = this.writing ? "COMMIT (write)" : "COMMIT (read)";
    const transaction = ["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "RELEASE"].includes(verb);
    const stats = this.stats(label);
    stats.calls++;
    stats.totalMs += ms;
    stats.durations.push(ms);
    if (transaction) this.current.transactionMs += ms;
    else this.current.statementMs += ms;
    this.current.dbMs += ms;
    this.running.dbMs += ms;
  }

  json(ms: number): void {
    this.running.jsonMs += ms;
    if (this.method) this.current.storeJsonMs += ms;
    else this.current.outsideJsonMs += ms;
  }

  zod(ms: number): void {
    this.running.zodMs += ms;
    if (this.method) this.current.storeZodMs += ms;
  }

  /** Runs a store method. Only the outermost one is measured. */
  inMethod<T>(name: string, run: () => T): T {
    if (!this.active || this.method) return run();
    const before = { ...this.running };
    this.method = name;
    const start = performance.now();
    try {
      return run();
    } finally {
      const ms = performance.now() - start;
      this.method = null;
      let stats = this.methods.get(name);
      if (!stats) {
        stats = { calls: 0, totalMs: 0, sqlMs: 0, jsonMs: 0, zodMs: 0 };
        this.methods.set(name, stats);
      }
      const sqlMs = this.running.dbMs - before.dbMs;
      stats.calls++;
      stats.totalMs += ms;
      stats.sqlMs += sqlMs;
      stats.jsonMs += this.running.jsonMs - before.jsonMs;
      stats.zodMs += this.running.zodMs - before.zodMs;
      this.current.storeJsMs += ms - sqlMs;
    }
  }
}

function normalizeSql(sql: string): string {
  return sql
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\?(?:, \?){2,}/g, "?, ...");
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

/** Replaces the node:sqlite prototype methods, so it also sees statements run while opening. */
export function instrumentSqlite(collector: Collector): void {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const prototype = sqlite.DatabaseSync.prototype as unknown as Record<string, AnyFunction>;
  const prepare = prototype.prepare!;
  const exec = prototype.exec!;
  prototype.exec = function (sql) {
    if (!collector.active) return exec.call(this, sql);
    const start = performance.now();
    try {
      return exec.call(this, sql);
    } finally {
      collector.execed(normalizeSql(sql as string), performance.now() - start);
    }
  };
  prototype.prepare = function (sql) {
    const label = normalizeSql(sql as string);
    const start = performance.now();
    const statement = prepare.call(this, sql) as Record<string, AnyFunction>;
    if (collector.active) collector.prepared(label, performance.now() - start);
    wrapStatement(collector, statement, label);
    return statement;
  };
}

function wrapStatement(
  collector: Collector,
  statement: Record<string, AnyFunction>,
  label: string,
): void {
  const timed = (name: string, count: (result: unknown) => number) => {
    const original = statement[name]!;
    statement[name] = function (...args) {
      if (!collector.active) return original.apply(statement, args);
      const start = performance.now();
      const result = original.apply(statement, args);
      collector.executed(label, performance.now() - start, count(result));
      return result;
    };
  };
  timed("get", (row) => (row === undefined ? 0 : 1));
  timed("all", (rows) => (rows as unknown[]).length);
  timed("run", (result) => Number((result as { changes: number }).changes));
  const iterate = statement.iterate!;
  statement.iterate = function (...args) {
    if (!collector.active) return iterate.apply(statement, args);
    let start = performance.now();
    const rows = iterate.apply(statement, args) as Iterator<unknown>;
    let ms = performance.now() - start;
    let count = 0;
    let open = true;
    const finish = () => {
      if (!open) return;
      open = false;
      collector.executed(label, ms, count);
    };
    return {
      next() {
        start = performance.now();
        const next = rows.next();
        ms += performance.now() - start;
        if (next.done) finish();
        else count++;
        return next;
      },
      return() {
        rows.return?.();
        finish();
        return { done: true, value: undefined };
      },
      [Symbol.iterator]() {
        return this;
      },
    };
  };
}

function wrapMethods(collector: Collector, owner: object, name: string, only?: string[]): void {
  const target = owner as Record<string, unknown>;
  for (const key of only ?? Object.getOwnPropertyNames(owner)) {
    const method = Object.getOwnPropertyDescriptor(owner, key)?.value as AnyFunction | undefined;
    if (key === "constructor" || typeof method !== "function") continue;
    target[key] = function (this: unknown, ...args: unknown[]) {
      return collector.inMethod(`${name}.${key}`, () => method.apply(this, args));
    };
  }
}

/** Times store methods, JSON and the workspace record schema of the checkout under test. */
export function instrumentStores(collector: Collector, target: Target): void {
  wrapMethods(collector, target.timelineBackend.SqliteTimelineBackend.prototype, "timeline");
  wrapMethods(collector, target.agentStorageTable.AgentStorageTable.prototype, "agentTable");
  // The record copy and validation around the write happen outside the table.
  wrapMethods(collector, target.agentStorage.AgentStorage.prototype, "agentStorage", [
    "writeRecord",
  ]);
  wrapMethods(collector, target.workspaceTable.WorkspaceRegistryTable.prototype, "workspaceTable");
  wrapMethods(collector, target.receiptsTable.MessageReceiptsTable.prototype, "receipts");

  for (const key of ["parse", "stringify"] as const) {
    const original = JSON[key] as AnyFunction;
    (JSON as unknown as Record<string, AnyFunction>)[key] = (...args) => {
      if (!collector.active) return original.apply(JSON, args);
      const start = performance.now();
      const result = original.apply(JSON, args);
      collector.json(performance.now() - start);
      return result;
    };
  }
  const schema = target.workspaceRecords.PersistedWorkspaceRecordSchema as unknown as {
    parse: AnyFunction;
  };
  const parse = schema.parse;
  schema.parse = function (...args) {
    if (!collector.active) return parse.apply(this, args);
    const start = performance.now();
    const result = parse.apply(this, args);
    collector.zod(performance.now() - start);
    return result;
  };
}

export function wrapStore<T extends object>(collector: Collector, store: T, name: string): T {
  wrapMethods(collector, store, name);
  return store;
}
