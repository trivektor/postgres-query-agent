// db.js
//
// A single shared connection pool. Nothing agent-specific here — just standard
// node-postgres setup. The interesting safety work happens in tools.js, where we
// wrap every model-driven query in a read-only transaction.

import "dotenv/config";
import pg from "pg";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // Keep the pool small for a learning tool.
  max: 4,
});
