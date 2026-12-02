DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE account (
  id INTEGER PRIMARY KEY,
  cash REAL NOT NULL,
  realized_pnl REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE positions (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  shares INTEGER NOT NULL,
  avg_cost REAL NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  side TEXT NOT NULL,
  shares INTEGER NOT NULL,
  price REAL NOT NULL,
  realized_pnl REAL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE watchlist (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE quote_cache (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  prev_close REAL,
  day_high REAL,
  day_low REAL,
  volume INTEGER,
  market_time INTEGER,
  fetched_at INTEGER NOT NULL
);
