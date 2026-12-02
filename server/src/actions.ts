// Server actions for the day-trading simulator.
//
// Prices come from the Yahoo Finance chart API (no key). Quotes are cached
// in the quote_cache table for ~60s; trades always execute against a fresh
// fetch. All money is virtual — nothing here touches a real broker.

import { defineAction, z, type ActionsModule, type SpaceDb } from "@hatch/space-sdk";
import { asc, desc, eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";

const STARTING_CASH = 1_000_000;
const QUOTE_STALE_MS = 60_000;
const LOT = 100; // TSE trading unit: orders are in 100-share lots.

const DEFAULT_WATCHLIST: Array<{ code: string; name: string }> = [
  { code: "7203", name: "トヨタ自動車" },
  { code: "6758", name: "ソニーグループ" },
  { code: "7974", name: "任天堂" },
  { code: "8306", name: "三菱UFJフィナンシャル・グループ" },
  { code: "9983", name: "ファーストリテイリング" },
  { code: "9984", name: "ソフトバンクグループ" },
  { code: "6861", name: "キーエンス" },
];

// ---------- Yahoo Finance ----------

type YahooChart = {
  name: string | null;
  price: number | null;
  prevClose: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  volume: number | null;
  marketTime: number | null; // epoch seconds
  points: Array<{ t: string; close: number; volume: number | null }>;
};

async function fetchYahooChart(
  code: string,
  range: string,
  interval: string,
): Promise<YahooChart | null> {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}.T` +
    `?range=${range}&interval=${interval}&includePrePost=false`;
  let json: unknown;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MuseSpace/1.0)" },
    });
    if (!res.ok) return null;
    json = await res.json();
  } catch {
    return null;
  }
  const root = json as {
    chart?: {
      result?: Array<{
        meta?: Record<string, unknown>;
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            close?: Array<number | null>;
            volume?: Array<number | null>;
          }>;
        };
      }> | null;
    };
  };
  const result = root.chart?.result?.[0];
  if (!result) return null;
  const meta = result.meta ?? {};
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const quote = result.indicators?.quote?.[0];
  const timestamps = result.timestamp ?? [];
  const closes = quote?.close ?? [];
  const volumes = quote?.volume ?? [];
  const points: YahooChart["points"] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const close = closes[i];
    if (ts == null || close == null) continue;
    points.push({
      t: new Date(ts * 1000).toISOString(),
      close,
      volume: volumes[i] ?? null,
    });
  }
  return {
    name:
      typeof meta.longName === "string"
        ? meta.longName
        : typeof meta.shortName === "string"
          ? meta.shortName
          : null,
    price: num(meta.regularMarketPrice),
    prevClose: num(meta.previousClose) ?? num(meta.chartPreviousClose),
    dayHigh: num(meta.regularMarketDayHigh),
    dayLow: num(meta.regularMarketDayLow),
    volume: num(meta.regularMarketVolume),
    marketTime: num(meta.regularMarketTime),
    points,
  };
}

// ---------- seeding / shared loads ----------

type Db = SpaceDb<typeof schema>;

async function ensureSeeded(db: Db): Promise<void> {
  const accounts = await db.select().from(schema.account).limit(1);
  if (accounts.length === 0) {
    await db
      .insert(schema.account)
      .values({ id: 1, cash: STARTING_CASH, realizedPnl: 0 });
  }
  const watched = await db.select({ code: schema.watchlist.code }).from(schema.watchlist).limit(1);
  if (watched.length === 0) {
    await db.insert(schema.watchlist).values(
      DEFAULT_WATCHLIST.map((w, i) => ({ code: w.code, name: w.name, sortOrder: i })),
    );
  }
}

const quoteOut = z.object({
  code: z.string(),
  name: z.string(),
  price: z.number().nullable(),
  prevClose: z.number().nullable(),
  change: z.number().nullable(),
  changePct: z.number().nullable(),
  dayHigh: z.number().nullable(),
  dayLow: z.number().nullable(),
  volume: z.number().nullable(),
  marketTime: z.string().nullable(),
  fetchedAt: z.string().nullable(),
  stale: z.boolean(),
});

type QuoteRow = typeof schema.quoteCache.$inferSelect;

function toQuoteOut(row: QuoteRow, stale: boolean): z.infer<typeof quoteOut> {
  const change = row.prevClose != null ? row.price - row.prevClose : null;
  return {
    code: row.code,
    name: row.name,
    price: row.price,
    prevClose: row.prevClose,
    change,
    changePct:
      change != null && row.prevClose != null && row.prevClose !== 0
        ? (change / row.prevClose) * 100
        : null,
    dayHigh: row.dayHigh,
    dayLow: row.dayLow,
    volume: row.volume,
    marketTime:
      row.marketTime != null ? new Date(row.marketTime * 1000).toISOString() : null,
    fetchedAt: new Date(row.fetchedAt).toISOString(),
    stale,
  };
}

async function refreshQuotes(
  db: Db,
  codes: string[],
  force: boolean,
): Promise<Map<string, QuoteRow>> {
  const unique = [...new Set(codes)];
  const out = new Map<string, QuoteRow>();
  if (unique.length === 0) return out;
  const cached = await db
    .select()
    .from(schema.quoteCache)
    .where(inArray(schema.quoteCache.code, unique));
  const now = Date.now();
  const toFetch: string[] = [];
  for (const code of unique) {
    const row = cached.find((r) => r.code === code);
    if (row && !force && now - row.fetchedAt < QUOTE_STALE_MS) {
      out.set(code, row);
    } else {
      toFetch.push(code);
    }
  }
  if (toFetch.length > 0) {
    const results = await Promise.all(
      toFetch.map(async (code) => ({ code, chart: await fetchYahooChart(code, "1d", "1m") })),
    );
    const upserts: BatchItem<"sqlite">[] = [];
    for (const { code, chart } of results) {
      if (chart && chart.price != null) {
        const row: QuoteRow = {
          code,
          name: chart.name ?? code,
          price: chart.price,
          prevClose: chart.prevClose,
          dayHigh: chart.dayHigh,
          dayLow: chart.dayLow,
          volume: chart.volume != null ? Math.round(chart.volume) : null,
          marketTime: chart.marketTime,
          fetchedAt: now,
        };
        out.set(code, row);
        upserts.push(
          db
            .insert(schema.quoteCache)
            .values(row)
            .onConflictDoUpdate({ target: schema.quoteCache.code, set: row }),
        );
      } else {
        // Fetch failed: fall back to whatever cache exists (marked stale by caller).
        const row = cached.find((r) => r.code === code);
        if (row) out.set(code, row);
      }
    }
    const [first, ...rest] = upserts;
    if (first) await db.batch([first, ...rest]);
  }
  return out;
}

// Fresh price for execution; throws a user-readable error when unavailable.
async function executionPrice(
  db: Db,
  code: string,
): Promise<{ price: number; name: string }> {
  const chart = await fetchYahooChart(code, "1d", "1m");
  if (!chart || chart.price == null) {
    throw new Error("現在の株価を取得できませんでした。通信状態を確認して、もう一度お試しください。");
  }
  const now = Date.now();
  const row: QuoteRow = {
    code,
    name: chart.name ?? code,
    price: chart.price,
    prevClose: chart.prevClose,
    dayHigh: chart.dayHigh,
    dayLow: chart.dayLow,
    volume: chart.volume != null ? Math.round(chart.volume) : null,
    marketTime: chart.marketTime,
    fetchedAt: now,
  };
  await db
    .insert(schema.quoteCache)
    .values(row)
    .onConflictDoUpdate({ target: schema.quoteCache.code, set: row });
  return { price: chart.price, name: chart.name ?? code };
}

const portfolioResponse = z.object({
  cash: z.number(),
  realizedPnl: z.number(),
  positions: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      shares: z.number(),
      avgCost: z.number(),
    }),
  ),
  trades: z.array(
    z.object({
      id: z.number(),
      code: z.string(),
      name: z.string(),
      side: z.enum(["buy", "sell"]),
      shares: z.number(),
      price: z.number(),
      realizedPnl: z.number().nullable(),
      executedAt: z.string(),
    }),
  ),
  watchlist: z.array(z.object({ code: z.string(), name: z.string() })),
});

// ---------- actions ----------

export const Actions = {
  getPortfolio: defineAction({
    description:
      "Returns the virtual account: cash, realized P&L, open positions, recent trade history, and the watchlist.",
    request: z.object({}),
    response: portfolioResponse,
    handler: async (ctx): Promise<z.infer<typeof portfolioResponse>> => {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const [acct] = await db.select().from(schema.account).limit(1);
      const positions = await db.select().from(schema.positions);
      const trades = await db
        .select()
        .from(schema.trades)
        .orderBy(desc(schema.trades.id))
        .limit(100);
      const watchlist = await db
        .select()
        .from(schema.watchlist)
        .orderBy(asc(schema.watchlist.sortOrder), asc(schema.watchlist.code));
      return {
        cash: acct?.cash ?? STARTING_CASH,
        realizedPnl: acct?.realizedPnl ?? 0,
        positions: positions.map((p) => ({
          code: p.code,
          name: p.name,
          shares: p.shares,
          avgCost: p.avgCost,
        })),
        trades: trades.map((t) => ({
          id: t.id,
          code: t.code,
          name: t.name,
          side: t.side,
          shares: t.shares,
          price: t.price,
          realizedPnl: t.realizedPnl,
          executedAt: t.createdAt.toISOString(),
        })),
        watchlist: watchlist.map((w) => ({ code: w.code, name: w.name })),
      };
    },
  }),

  getQuotes: defineAction({
    description:
      "Returns the latest quotes for the given TSE codes, refreshing from Yahoo Finance when the cache is older than about a minute.",
    request: z.object({
      codes: z.array(z.string().regex(/^\d{4}$/)).min(1).max(40),
      force: z.boolean().default(false),
    }),
    response: z.object({ quotes: z.array(quoteOut) }),
    handler: async (ctx, args): Promise<{ quotes: Array<z.infer<typeof quoteOut>> }> => {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const rows = await refreshQuotes(db, args.codes, args.force);
      const now = Date.now();
      const quotes: Array<z.infer<typeof quoteOut>> = [];
      for (const code of args.codes) {
        const row = rows.get(code);
        if (row) {
          quotes.push(toQuoteOut(row, now - row.fetchedAt >= QUOTE_STALE_MS));
        } else {
          quotes.push({
            code,
            name: code,
            price: null,
            prevClose: null,
            change: null,
            changePct: null,
            dayHigh: null,
            dayLow: null,
            volume: null,
            marketTime: null,
            fetchedAt: null,
            stale: true,
          });
        }
      }
      return { quotes };
    },
  }),

  getChart: defineAction({
    description:
      "Returns the price series for one TSE code: intraday 1-minute bars for 1d, 15-minute bars for 5d, daily bars for 1mo.",
    request: z.object({
      code: z.string().regex(/^\d{4}$/),
      range: z.enum(["1d", "5d", "1mo"]),
    }),
    response: z.object({
      ok: z.boolean(),
      name: z.string().nullable(),
      prevClose: z.number().nullable(),
      latestPrice: z.number().nullable(),
      marketTime: z.string().nullable(),
      points: z.array(
        z.object({ t: z.string(), close: z.number(), volume: z.number().nullable() }),
      ),
    }),
    handler: async (ctx, args) => {
      const db = ctx.db<typeof schema>();
      const spec =
        args.range === "1d"
          ? { range: "1d", interval: "1m" }
          : args.range === "5d"
            ? { range: "5d", interval: "15m" }
            : { range: "1mo", interval: "1d" };
      const chart = await fetchYahooChart(args.code, spec.range, spec.interval);
      if (!chart) {
        return {
          ok: false,
          name: null,
          prevClose: null,
          latestPrice: null,
          marketTime: null,
          points: [],
        };
      }
      // Keep the quote cache warm with what we just fetched.
      if (chart.price != null) {
        const row: QuoteRow = {
          code: args.code,
          name: chart.name ?? args.code,
          price: chart.price,
          prevClose: chart.prevClose,
          dayHigh: chart.dayHigh,
          dayLow: chart.dayLow,
          volume: chart.volume != null ? Math.round(chart.volume) : null,
          marketTime: chart.marketTime,
          fetchedAt: Date.now(),
        };
        await db
          .insert(schema.quoteCache)
          .values(row)
          .onConflictDoUpdate({ target: schema.quoteCache.code, set: row });
      }
      return {
        ok: true,
        name: chart.name,
        prevClose: chart.prevClose,
        latestPrice: chart.price,
        marketTime:
          chart.marketTime != null
            ? new Date(chart.marketTime * 1000).toISOString()
            : null,
        points: chart.points,
      };
    },
  }),

  buy: defineAction({
    description:
      "Buys the given number of 100-share lots of a TSE code at the latest price, using virtual cash.",
    request: z.object({
      code: z.string().regex(/^\d{4}$/),
      lots: z.number().int().min(1).max(1000),
    }),
    response: z.object({
      ok: z.literal(true),
      price: z.number(),
      shares: z.number(),
      amount: z.number(),
    }),
    handler: async (
      ctx,
      args,
    ): Promise<{ ok: true; price: number; shares: number; amount: number }> => {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const { price, name } = await executionPrice(db, args.code);
      const shares = args.lots * LOT;
      const amount = price * shares;
      const [acct] = await db.select().from(schema.account).limit(1);
      const cash = acct?.cash ?? STARTING_CASH;
      if (amount > cash) {
        throw new Error(
          `買付余力が不足しています（必要額 ¥${Math.round(amount).toLocaleString("ja-JP")} / 現金 ¥${Math.round(cash).toLocaleString("ja-JP")}）。`,
        );
      }
      const [pos] = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.code, args.code));
      const newShares = (pos?.shares ?? 0) + shares;
      const newAvg =
        ((pos?.shares ?? 0) * (pos?.avgCost ?? 0) + amount) / newShares;
      const statements: BatchItem<"sqlite">[] = [
        db
          .update(schema.account)
          .set({ cash: cash - amount, updatedAt: new Date() })
          .where(eq(schema.account.id, 1)),
        db.insert(schema.trades).values({
          code: args.code,
          name: pos?.name ?? name,
          side: "buy",
          shares,
          price,
          realizedPnl: null,
        }),
      ];
      if (pos) {
        statements.push(
          db
            .update(schema.positions)
            .set({ shares: newShares, avgCost: newAvg, updatedAt: new Date() })
            .where(eq(schema.positions.code, args.code)),
        );
      } else {
        statements.push(
          db.insert(schema.positions).values({
            code: args.code,
            name,
            shares: newShares,
            avgCost: newAvg,
          }),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, price, shares, amount };
    },
  }),

  sell: defineAction({
    description:
      "Sells the given number of 100-share lots of a held TSE code at the latest price and books the realized P&L.",
    request: z.object({
      code: z.string().regex(/^\d{4}$/),
      lots: z.number().int().min(1).max(1000),
    }),
    response: z.object({
      ok: z.literal(true),
      price: z.number(),
      shares: z.number(),
      amount: z.number(),
      realizedPnl: z.number(),
    }),
    handler: async (
      ctx,
      args,
    ): Promise<{
      ok: true;
      price: number;
      shares: number;
      amount: number;
      realizedPnl: number;
    }> => {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const [pos] = await db
        .select()
        .from(schema.positions)
        .where(eq(schema.positions.code, args.code));
      const shares = args.lots * LOT;
      if (!pos) {
        throw new Error("この銘柄は保有していません。");
      }
      if (shares > pos.shares) {
        throw new Error(
          `保有株数が不足しています（保有 ${pos.shares.toLocaleString("ja-JP")} 株 / 売却指定 ${shares.toLocaleString("ja-JP")} 株）。`,
        );
      }
      const { price, name } = await executionPrice(db, args.code);
      const amount = price * shares;
      const realizedPnl = (price - pos.avgCost) * shares;
      const [acct] = await db.select().from(schema.account).limit(1);
      const cash = acct?.cash ?? STARTING_CASH;
      const totalRealized = (acct?.realizedPnl ?? 0) + realizedPnl;
      const remaining = pos.shares - shares;
      const statements: BatchItem<"sqlite">[] = [
        db
          .update(schema.account)
          .set({ cash: cash + amount, realizedPnl: totalRealized, updatedAt: new Date() })
          .where(eq(schema.account.id, 1)),
        db.insert(schema.trades).values({
          code: args.code,
          name: pos.name ?? name,
          side: "sell",
          shares,
          price,
          realizedPnl,
        }),
      ];
      if (remaining > 0) {
        statements.push(
          db
            .update(schema.positions)
            .set({ shares: remaining, updatedAt: new Date() })
            .where(eq(schema.positions.code, args.code)),
        );
      } else {
        statements.push(
          db.delete(schema.positions).where(eq(schema.positions.code, args.code)),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true, price, shares, amount, realizedPnl };
    },
  }),

  addWatch: defineAction({
    description:
      "Adds a TSE code to the watchlist after verifying the symbol exists on Yahoo Finance.",
    request: z.object({ code: z.string().regex(/^\d{4}$/) }),
    response: z.object({ ok: z.literal(true), name: z.string() }),
    handler: async (ctx, args): Promise<{ ok: true; name: string }> => {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const chart = await fetchYahooChart(args.code, "1d", "1m");
      if (!chart || chart.price == null) {
        throw new Error(
          `証券コード ${args.code} の株価が見つかりませんでした。東証の4桁コードか確認してください。`,
        );
      }
      const name = chart.name ?? args.code;
      const existing = await db.select({ sortOrder: schema.watchlist.sortOrder }).from(schema.watchlist);
      const nextOrder = existing.reduce((m, r) => Math.max(m, r.sortOrder), -1) + 1;
      await db
        .insert(schema.watchlist)
        .values({ code: args.code, name, sortOrder: nextOrder })
        .onConflictDoNothing();
      ctx.invalidateQueries();
      return { ok: true, name };
    },
  }),

  removeWatch: defineAction({
    description: "Removes a code from the watchlist. Open positions are not affected.",
    request: z.object({ code: z.string().regex(/^\d{4}$/) }),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx, args): Promise<{ ok: true }> => {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.watchlist).where(eq(schema.watchlist.code, args.code));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  resetAccount: defineAction({
    description:
      "Resets the simulator: cash back to ¥1,000,000, positions and trade history cleared, realized P&L zeroed. The watchlist is kept.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    handler: async (ctx): Promise<{ ok: true }> => {
      const db = ctx.db<typeof schema>();
      await ensureSeeded(db);
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.positions),
        db.delete(schema.trades),
        db
          .update(schema.account)
          .set({ cash: STARTING_CASH, realizedPnl: 0, updatedAt: new Date() })
          .where(eq(schema.account.id, 1)),
      ];
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
