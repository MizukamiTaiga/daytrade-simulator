import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Single-row virtual account (id is always 1).
export const account = sqliteTable("account", {
  id: integer("id").primaryKey(),
  cash: real("cash").notNull(),
  realizedPnl: real("realized_pnl").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Open positions, one row per held symbol.
export const positions = sqliteTable("positions", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  shares: integer("shares").notNull(),
  avgCost: real("avg_cost").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Execution history. realizedPnl is set on sells, null on buys.
export const trades = sqliteTable("trades", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  code: text("code").notNull(),
  name: text("name").notNull(),
  side: text("side", { enum: ["buy", "sell"] }).notNull(),
  shares: integer("shares").notNull(),
  price: real("price").notNull(),
  realizedPnl: real("realized_pnl"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Symbols the user watches, in display order.
export const watchlist = sqliteTable("watchlist", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
});

// Latest quote per symbol, refreshed from Yahoo Finance when stale.
export const quoteCache = sqliteTable("quote_cache", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  price: real("price").notNull(),
  prevClose: real("prev_close"),
  dayHigh: real("day_high"),
  dayLow: real("day_low"),
  volume: integer("volume"),
  marketTime: integer("market_time"), // epoch seconds, exchange time
  fetchedAt: integer("fetched_at").notNull(), // epoch ms
});
