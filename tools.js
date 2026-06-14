// tools.js
//
// Three tools that let the model explore a database the way a careful analyst
// would: look at the schema, run SELECTs, and check query plans.
//
// THE CENTRAL SAFETY IDEA: the model writes the SQL, so we must assume the SQL
// is hostile or buggy. We do NOT trust a regex to catch every mutation. Instead
// every query the model runs executes inside a READ ONLY transaction with a
// statement timeout, and we ROLLBACK no matter what. Postgres itself then
// rejects any INSERT/UPDATE/DELETE/DDL, and no runaway query can hang forever.

import { pool } from "./db.js";

const MAX_ROWS = 200; // cap rows so a "SELECT *" can't flood the context window
const STATEMENT_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// runReadOnly: the safety wrapper EVERY query goes through.
//
// 1. Grab a dedicated client from the pool.
// 2. BEGIN a transaction marked READ ONLY  -> Postgres blocks all writes/DDL.
// 3. SET LOCAL statement_timeout           -> kills slow queries automatically.
// 4. Run the query.
// 5. ALWAYS ROLLBACK in finally            -> nothing the model does persists.
// ---------------------------------------------------------------------------
async function runReadOnly(sql, params = []) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const result = await client.query(sql, params);
    return result;
  } finally {
    // Roll back even on success: we never want side effects from agent queries.
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback errors */
    }
    client.release();
  }
}

// A cheap first line of defense so the model gets a clear, friendly error
// instead of a raw Postgres "cannot execute ... in a read-only transaction".
// The read-only transaction above is the REAL guard; this is just for UX.
function assertLooksReadOnly(sql) {
  const stripped = sql.replace(/--.*$/gm, "").trim().toLowerCase();
  const firstWord = stripped.split(/\s+/)[0];
  const allowed = new Set([
    "select",
    "with",
    "explain",
    "show",
    "table",
    "values",
  ]);
  if (!allowed.has(firstWord)) {
    throw new Error(
      `Only read-only queries are allowed. Got a statement starting with "${firstWord}".`,
    );
  }
}

// ---------------------------------------------------------------------------
// TOOL SCHEMAS — what the model sees.
// ---------------------------------------------------------------------------
export const toolSchemas = [
  {
    name: "inspect_schema",
    description:
      "Inspect the database structure. With no table name, lists all tables. " +
      "With a table name, returns its columns, types, and nullability. " +
      "Always inspect the schema before writing a query.",
    input_schema: {
      type: "object",
      properties: {
        table: {
          type: "string",
          description:
            "Optional table name. Omit to list all tables in the public schema.",
        },
      },
    },
  },
  {
    name: "run_query",
    description:
      "Execute a read-only SQL SELECT and return up to 200 rows as JSON. " +
      "Writes and DDL are rejected. Use parameterized $1, $2 placeholders for " +
      "any literal values and pass them in `params`.",
    input_schema: {
      type: "object",
      properties: {
        sql: {
          type: "string",
          description: "A single read-only SQL statement.",
        },
        params: {
          type: "array",
          description: "Values for $1, $2, ... placeholders in the SQL.",
          items: {},
        },
      },
      required: ["sql"],
    },
  },
  {
    name: "explain_plan",
    description:
      "Return the Postgres query plan for a SELECT (EXPLAIN). Set analyze=true " +
      "to actually run it and get real timings. Use this to reason about " +
      "performance, indexes, and row estimates.",
    input_schema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "The SELECT to explain." },
        analyze: {
          type: "boolean",
          description:
            "If true, run EXPLAIN ANALYZE for real timings. Default false.",
        },
      },
      required: ["sql"],
    },
  },
];

// ---------------------------------------------------------------------------
// TOOL HANDLERS
// ---------------------------------------------------------------------------
const handlers = {
  async inspect_schema({ table }) {
    if (!table) {
      const { rows } = await runReadOnly(
        `SELECT table_name
           FROM information_schema.tables
          WHERE table_schema = 'public'
          ORDER BY table_name`,
      );
      return rows.map((r) => r.table_name).join("\n") || "(no tables)";
    }

    const { rows } = await runReadOnly(
      `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY ordinal_position`,
      [table],
    );
    if (rows.length === 0)
      return `No table named "${table}" in the public schema.`;
    return rows
      .map(
        (r) =>
          `${r.column_name} ${r.data_type}${r.is_nullable === "NO" ? " NOT NULL" : ""}`,
      )
      .join("\n");
  },

  async run_query({ sql, params = [] }) {
    assertLooksReadOnly(sql);
    const { rows } = await runReadOnly(sql, params);
    const clipped = rows.slice(0, MAX_ROWS);
    const note =
      rows.length > MAX_ROWS
        ? `\n\n...[${rows.length - MAX_ROWS} more rows omitted]`
        : "";
    return JSON.stringify(clipped, null, 2) + note;
  },

  async explain_plan({ sql, analyze = false }) {
    assertLooksReadOnly(sql);
    // EXPLAIN ANALYZE executes the query, but our read-only transaction means a
    // SELECT is still safe (and a sneaky write would be rejected by Postgres).
    const prefix = analyze
      ? "EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)"
      : "EXPLAIN";
    const { rows } = await runReadOnly(`${prefix} ${sql}`);
    return rows.map((r) => r["QUERY PLAN"]).join("\n");
  },
};

// ---------------------------------------------------------------------------
// DISPATCHER — same shape as the filesystem agent. Errors come back as tool
// results (isError=true) so the model can read the Postgres error and fix its
// own SQL on the next turn instead of crashing the program.
// ---------------------------------------------------------------------------
export async function runTool(name, input) {
  const handler = handlers[name];
  if (!handler) return { content: `Unknown tool: ${name}`, isError: true };
  try {
    const content = await handler(input);
    return { content, isError: false };
  } catch (err) {
    return { content: `Error running ${name}: ${err.message}`, isError: true };
  }
}
