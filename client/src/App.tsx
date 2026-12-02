import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
CartesianGrid,
Line,
LineChart,
ReferenceLine,
ResponsiveContainer,
Tooltip,
XAxis,
YAxis,
} from "recharts";
import { SafeAreaTopScrim, setFailureNoticeText } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

setFailureNoticeText(() => null);

type Portfolio = ApiResponse<typeof api, "getPortfolio">;
type Quote = ApiResponse<typeof api, "getQuotes">["quotes"][number];
type Position = Portfolio["positions"][number];
type Trade = Portfolio["trades"][number];
type RangeKey = "1d" | "5d" | "1mo";

const yen = (v: number) =>
  `¥${Math.round(v).toLocaleString("ja-JP")}`;
const yenSigned = (v: number) =>
  `${v > 0 ? "+" : v < 0 ? "−" : ""}¥${Math.abs(Math.round(v)).toLocaleString("ja-JP")}`;
const priceFmt = (v: number) =>
  v.toLocaleString("ja-JP", { maximumFractionDigits: 1 });
const pctFmt = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;

function timeJst(iso: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

function dateTimeJst(iso: string): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

function pnlClass(v: number | null | undefined): string {
  if (v == null || v === 0) return "text-[var(--dim)]";
  return v > 0 ? "text-[var(--up)]" : "text-[var(--down)]";
}

export function App() {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string>("7203");
  const [range, setRange] = useState<RangeKey>("1d");
  const [lots, setLots] = useState(1);
  const [codeInput, setCodeInput] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [tradeError, setTradeError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showNotice = (msg: string) => {
    setNotice(msg);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 5000);
  };

  const portfolio = useQuery({
    queryKey: ["portfolio"],
    queryFn: () => api.getPortfolio({}),
  });

  const codes = useMemo(() => {
    const set = new Set<string>();
    for (const w of portfolio.data?.watchlist ?? []) set.add(w.code);
    for (const p of portfolio.data?.positions ?? []) set.add(p.code);
    if (selected) set.add(selected);
    return [...set].sort();
  }, [portfolio.data, selected]);
  const codesKey = codes.join(",");

  const quotes = useQuery({
    queryKey: ["quotes", codesKey],
    queryFn: () => api.getQuotes({ codes, force: false }),
    enabled: codes.length > 0,
    refetchInterval: 60_000,
  });

  const quoteMap = useMemo(() => {
    const m = new Map<string, Quote>();
    for (const q of quotes.data?.quotes ?? []) m.set(q.code, q);
    return m;
  }, [quotes.data]);

  const chart = useQuery({
    queryKey: ["chart", selected, range],
    queryFn: () => api.getChart({ code: selected, range }),
    enabled: /^\d{4}$/.test(selected),
    refetchInterval: range === "1d" ? 60_000 : false,
  });

  // Keep the selection valid when the watchlist changes.
  useEffect(() => {
    const wl = portfolio.data?.watchlist ?? [];
    const ps = portfolio.data?.positions ?? [];
    if (
      wl.length > 0 &&
      !wl.some((w) => w.code === selected) &&
      !ps.some((p) => p.code === selected)
    ) {
      setSelected(wl[0]!.code);
    }
  }, [portfolio.data, selected]);

  const invalidatePortfolio = () =>
    queryClient.invalidateQueries({ queryKey: ["portfolio"] });

  const buy = useMutation({
    mutationFn: async () => await api.buy({ code: selected, lots }),
    onSuccess: (r) => {
      setTradeError(null);
      showNotice(
        `買付：${selected} ${r.shares.toLocaleString("ja-JP")}株 @ ¥${priceFmt(r.price)}（${yen(r.amount)}）`,
      );
      void invalidatePortfolio();
    },
    onError: (e) => setTradeError(e instanceof Error ? e.message : "買付に失敗しました。"),
  });

  const sell = useMutation({
    mutationFn: async () => await api.sell({ code: selected, lots }),
    onSuccess: (r) => {
      setTradeError(null);
      showNotice(
        `売却：${selected} ${r.shares.toLocaleString("ja-JP")}株 @ ¥${priceFmt(r.price)}（実現損益 ${yenSigned(r.realizedPnl)}）`,
      );
      void invalidatePortfolio();
    },
    onError: (e) => setTradeError(e instanceof Error ? e.message : "売却に失敗しました。"),
  });

  const addWatch = useMutation({
    mutationFn: async (code: string) => await api.addWatch({ code }),
    onSuccess: (r, code) => {
      setCodeError(null);
      setCodeInput("");
      setSelected(code);
      showNotice(`ウォッチリストに追加：${code} ${r.name}`);
      void invalidatePortfolio();
    },
    onError: (e) =>
      setCodeError(e instanceof Error ? e.message : "銘柄を追加できませんでした。"),
  });

  const removeWatch = useMutation({
    mutationFn: async (code: string) => await api.removeWatch({ code }),
    onSuccess: () => void invalidatePortfolio(),
    onError: (e) => showNotice(e instanceof Error ? e.message : "削除に失敗しました。"),
  });

  const reset = useMutation({
    mutationFn: async () => await api.resetAccount({}),
    onSuccess: () => {
      setConfirmReset(false);
      setTradeError(null);
      showNotice("リセットしました（現金 ¥1,000,000）");
      void invalidatePortfolio();
    },
    onError: (e) => showNotice(e instanceof Error ? e.message : "リセットに失敗しました。"),
  });

  const refreshAll = useMutation({
    mutationFn: async () =>
      await api.getQuotes({ codes, force: true }),
    onSuccess: (data) => {
      queryClient.setQueryData(["quotes", codesKey], data);
      void queryClient.invalidateQueries({ queryKey: ["chart", selected, range] });
    },
    onError: (e) => showNotice(e instanceof Error ? e.message : "更新に失敗しました。"),
  });

  const data = portfolio.data;
  const selQuote = quoteMap.get(selected);
  const selPosition: Position | undefined = data?.positions.find((p) => p.code === selected);
  const selName =
    data?.watchlist.find((w) => w.code === selected)?.name ??
    selPosition?.name ??
    selQuote?.name ??
    selected;

  // Portfolio totals
  const holdingsValue = (data?.positions ?? []).reduce((sum, p) => {
    const q = quoteMap.get(p.code);
    return sum + (q?.price != null ? q.price * p.shares : p.avgCost * p.shares);
  }, 0);
  const unrealized = (data?.positions ?? []).reduce((sum, p) => {
    const q = quoteMap.get(p.code);
    return sum + (q?.price != null ? (q.price - p.avgCost) * p.shares : 0);
  }, 0);
  const totalAssets = (data?.cash ?? 0) + holdingsValue;

  const chartPoints = useMemo(() => {
    const pts = chart.data?.points ?? [];
    // Simple moving averages over the closes. A window is only filled once
    // enough bars exist, so the early part of each line stays empty.
    const sma = (window: number, i: number): number | null => {
      if (i < window - 1) return null;
      let sum = 0;
      for (let j = i - window + 1; j <= i; j++) sum += pts[j]!.close;
      return sum / window;
    };
    return pts.map((p, i) => ({
      t: p.t,
      close: p.close,
      ma5: sma(5, i),
      ma25: sma(25, i),
      ma75: sma(75, i),
      label:
        range === "1mo"
          ? new Intl.DateTimeFormat("ja-JP", {
              timeZone: "Asia/Tokyo",
              month: "numeric",
              day: "numeric",
            }).format(new Date(p.t))
          : timeJst(p.t).slice(0, 5),
    }));
  }, [chart.data, range]);

  const baseline = range === "1d" ? chart.data?.prevClose : null;
  const lastClose = chartPoints[chartPoints.length - 1]?.close ?? null;
  const firstClose = chartPoints[0]?.close ?? null;
  const trendRef = baseline ?? firstClose;
  const lineColor =
    lastClose != null && trendRef != null && lastClose < trendRef
      ? "var(--down)"
      : "var(--up)";

  const estAmount =
    selQuote?.price != null ? selQuote.price * lots * 100 : null;
  const maxSellLots = selPosition ? Math.floor(selPosition.shares / 100) : 0;

  const submitCode = () => {
    const code = codeInput.trim();
    if (!/^\d{4}$/.test(code)) {
      setCodeError("東証の証券コード4桁で入力してください。");
      return;
    }
    addWatch.mutate(code);
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />

      <main className="mx-auto w-full max-w-6xl px-3 pb-10 sm:px-4">
        {/* ===== Portfolio summary ===== */}
        <section aria-label="資産サマリー" className="pt-3">
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--border)] md:grid-cols-5">
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-xs text-[var(--dim)]">総資産（仮想）</p>
              <p className="num text-xl font-semibold leading-7">
                {data ? yen(totalAssets) : "—"}
              </p>
            </div>
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-xs text-[var(--dim)]">現金</p>
              <p className="num text-base leading-7">{data ? yen(data.cash) : "—"}</p>
            </div>
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-xs text-[var(--dim)]">株式評価額</p>
              <p className="num text-base leading-7">{data ? yen(holdingsValue) : "—"}</p>
            </div>
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-xs text-[var(--dim)]">含み損益</p>
              <p className={`num text-base leading-7 ${pnlClass(unrealized)}`}>
                {data ? yenSigned(unrealized) : "—"}
              </p>
            </div>
            <div className="col-span-2 bg-[var(--surface)] px-3 py-2.5 md:col-span-1">
              <p className="text-xs text-[var(--dim)]">実現損益（累計）</p>
              <p className={`num text-base leading-7 ${pnlClass(data?.realizedPnl ?? 0)}`}>
                {data ? yenSigned(data.realizedPnl) : "—"}
              </p>
            </div>
          </div>
        </section>

        <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,1fr)_360px]">
          {/* ===== Chart + trade ===== */}
          <section
            aria-label="チャートと売買"
            className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
          >
            <div className="border-b border-[var(--border)] px-3 pb-2 pt-3">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h2 className="text-base font-semibold">
                  {selName}
                  <span className="num ml-2 text-sm font-normal text-[var(--dim)]">
                    {selected}
                  </span>
                </h2>
                {selPosition && (
                  <span className="text-xs text-[var(--dim)]">
                    保有 {selPosition.shares.toLocaleString("ja-JP")}株 ／ 平均取得 ¥
                    {priceFmt(selPosition.avgCost)}
                  </span>
                )}
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-3">
                <p className="num text-4xl font-semibold leading-10">
                  {selQuote?.price != null ? priceFmt(selQuote.price) : "—"}
                </p>
                {selQuote?.change != null && (
                  <p className={`num text-base ${pnlClass(selQuote.change)}`}>
                    {selQuote.change >= 0 ? "+" : "−"}
                    {priceFmt(Math.abs(selQuote.change))}
                    {selQuote.changePct != null && (
                      <span className="ml-1">（{pctFmt(selQuote.changePct)}）</span>
                    )}
                  </p>
                )}
                <p className="text-xs text-[var(--dim)]">前日比</p>
              </div>
              <div className="num mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-[var(--dim)]">
                <span>
                  高値 {selQuote?.dayHigh != null ? priceFmt(selQuote.dayHigh) : "—"}
                </span>
                <span>
                  安値 {selQuote?.dayLow != null ? priceFmt(selQuote.dayLow) : "—"}
                </span>
                <span>
                  出来高{" "}
                  {selQuote?.volume != null
                    ? selQuote.volume.toLocaleString("ja-JP")
                    : "—"}
                </span>
                <span>株価時刻 {timeJst(selQuote?.marketTime ?? null)} JST</span>
              </div>
            </div>

            <div className="flex items-center gap-1 px-3 pt-2">
              {(["1d", "5d", "1mo"] as RangeKey[]).map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={range === r}
                  onClick={() => setRange(r)}
                  className={`rounded px-3 text-sm ${
                    range === r
                      ? "bg-[var(--accent)] font-semibold text-black"
                      : "bg-[var(--surface2)] text-[var(--dim)]"
                  }`}
                >
                  {r === "1d" ? "日中" : r === "5d" ? "5日" : "1ヶ月"}
                </button>
              ))}
              <button
                type="button"
                onClick={() => refreshAll.mutate()}
                disabled={refreshAll.isPending || codes.length === 0}
                className="ml-auto rounded bg-[var(--surface2)] px-3 text-sm text-[var(--text)] disabled:opacity-50"
              >
                {refreshAll.isPending ? "更新中…" : "更新"}
              </button>
            </div>

            <div
              className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 pt-2 text-xs text-[var(--dim)]"
              aria-label="移動平均線の凡例"
            >
              <span className="flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block h-0.5 w-5"
                  style={{ background: "var(--ma5)" }}
                />
                移動平均 5
              </span>
              <span className="flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block h-0.5 w-5"
                  style={{ background: "var(--ma25)" }}
                />
                移動平均 25
              </span>
              <span className="flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block h-0.5 w-5"
                  style={{ background: "var(--ma75)" }}
                />
                移動平均 75
              </span>
            </div>

            <div className="h-56 px-1 pt-1 sm:h-64" aria-label="価格チャート">
              {chart.isPending ? (
                <p className="px-2 pt-8 text-sm text-[var(--dim)]">チャートを読み込み中…</p>
              ) : chart.data && !chart.data.ok ? (
                <p className="px-2 pt-8 text-sm text-[var(--dim)]">
                  チャートを取得できませんでした。「更新」でもう一度お試しください。
                </p>
              ) : chartPoints.length === 0 ? (
                <p className="px-2 pt-8 text-sm text-[var(--dim)]">
                  表示できる価格データがありません（休場日など）。
                </p>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={chartPoints} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: "var(--dim)" }}
                      tickLine={false}
                      axisLine={{ stroke: "var(--border)" }}
                      minTickGap={48}
                    />
                    <YAxis
                      domain={["auto", "auto"]}
                      tick={{ fontSize: 11, fill: "var(--dim)" }}
                      tickLine={false}
                      axisLine={false}
                      width={56}
                      tickFormatter={(v: number) => priceFmt(v)}
                    />
                    <Tooltip
                      contentStyle={{
                        background: "var(--surface2)",
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        fontSize: 12,
                      }}
                      labelStyle={{ color: "var(--dim)" }}
                      formatter={(value, name) => {
                        const label =
                          name === "ma5"
                            ? "移動平均 5"
                            : name === "ma25"
                              ? "移動平均 25"
                              : name === "ma75"
                                ? "移動平均 75"
                                : "終値";
                        return [
                          `¥${priceFmt(Number(value))}`,
                          label,
                        ] as [string, string];
                      }}
                    />
                    {baseline != null && (
                      <ReferenceLine
                        y={baseline}
                        stroke="var(--dim)"
                        strokeDasharray="4 4"
                        label={{
                          value: `前日終値 ${priceFmt(baseline)}`,
                          position: "insideTopRight",
                          fontSize: 11,
                          fill: "var(--dim)",
                        }}
                      />
                    )}
                    <Line
                      type="monotone"
                      dataKey="ma75"
                      name="ma75"
                      stroke="var(--ma75)"
                      strokeWidth={1.2}
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="ma25"
                      name="ma25"
                      stroke="var(--ma25)"
                      strokeWidth={1.2}
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="ma5"
                      name="ma5"
                      stroke="var(--ma5)"
                      strokeWidth={1.2}
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="close"
                      name="close"
                      stroke={lineColor}
                      strokeWidth={1.8}
                      dot={false}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
            <p className="px-3 pb-2 text-xs text-[var(--dim)]">
              価格は Yahoo Finance の遅延データです（取得 {timeJst(selQuote?.fetchedAt ?? null)} JST）。
              実際の取引はできません。
            </p>

            {/* Trade panel */}
            <div className="border-t border-[var(--border)] px-3 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="lots" className="text-sm text-[var(--dim)]">
                  数量（単元）
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="単元数を減らす"
                    onClick={() => setLots((v) => Math.max(1, v - 1))}
                    className="w-9 rounded bg-[var(--surface2)] text-lg"
                  >
                    −
                  </button>
                  <input
                    id="lots"
                    {...FIELDS.buy.lots}
                    type="number"
                    inputMode="numeric"
                    value={lots}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      setLots(Number.isFinite(v) ? Math.min(1000, Math.max(1, Math.trunc(v) || 1)) : 1);
                    }}
                    className="num w-16 rounded border border-[var(--border)] bg-[var(--surface2)] px-2 text-center text-base"
                  />
                  <button
                    type="button"
                    aria-label="単元数を増やす"
                    onClick={() => setLots((v) => Math.min(1000, v + 1))}
                    className="w-9 rounded bg-[var(--surface2)] text-lg"
                  >
                    ＋
                  </button>
                </div>
                <span className="num text-sm text-[var(--dim)]">
                  ＝ {(lots * 100).toLocaleString("ja-JP")}株
                  {estAmount != null && (
                    <span className="ml-2 text-[var(--text)]">約 {yen(estAmount)}</span>
                  )}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => buy.mutate()}
                  disabled={buy.isPending || selQuote?.price == null}
                  className="rounded bg-[var(--up)] px-4 py-2 text-base font-semibold text-white disabled:opacity-50"
                >
                  {buy.isPending ? "買付中…" : "買い（成行）"}
                </button>
                <button
                  type="button"
                  onClick={() => sell.mutate()}
                  disabled={sell.isPending || !selPosition || lots > maxSellLots}
                  className="rounded bg-[var(--down)] px-4 py-2 text-base font-semibold text-white disabled:opacity-50"
                >
                  {sell.isPending ? "売却中…" : "売り（成行）"}
                </button>
              </div>
              {!selPosition && (
                <p className="mt-2 text-xs text-[var(--dim)]">この銘柄は未保有です。</p>
              )}
              {selPosition && lots > maxSellLots && (
                <p className="mt-2 text-xs text-[var(--down)]">
                  保有は {selPosition.shares.toLocaleString("ja-JP")}株（{maxSellLots}単元）までです。
                </p>
              )}
              {tradeError && (
                <p role="alert" className="mt-2 text-sm text-[var(--up)]">
                  {tradeError}
                </p>
              )}
              <p className="mt-2 text-xs text-[var(--dim)]">
                売買は100株単位・成行のみ。約定価格は注文時点の最新価格です。
              </p>
            </div>
          </section>

          {/* ===== Watchlist / positions / trades ===== */}
          <div className="flex flex-col gap-3">
            <section
              aria-label="ウォッチリスト"
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
            >
              <h3 className="border-b border-[var(--border)] px-3 py-2 text-sm font-semibold">
                ウォッチリスト
              </h3>
              {quotes.isError && (
                <p className="px-3 py-2 text-sm text-[var(--up)]">
                  株価を取得できませんでした。時間をおいて「更新」を押してください。
                </p>
              )}
              <ul>
                {(data?.watchlist ?? []).map((w) => {
                  const q = quoteMap.get(w.code);
                  const held = data?.positions.find((p) => p.code === w.code);
                  return (
                    <li
                      key={w.code}
                      className={`flex items-center border-b border-[var(--border)] last:border-b-0 ${
                        selected === w.code ? "bg-[var(--surface2)]" : ""
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelected(w.code)}
                        aria-pressed={selected === w.code}
                        className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">
                            {w.name}
                            {held && (
                              <span className="ml-1.5 rounded bg-[var(--accent)] px-1 text-[11px] font-semibold text-black">
                                保有
                              </span>
                            )}
                          </span>
                          <span className="num block text-xs text-[var(--dim)]">{w.code}</span>
                        </span>
                        <span className="text-right">
                          <span className="num block text-base">
                            {q?.price != null ? priceFmt(q.price) : "—"}
                          </span>
                          <span className={`num block text-xs ${pnlClass(q?.change)}`}>
                            {q?.changePct != null ? pctFmt(q.changePct) : "—"}
                            {q?.stale && <span className="ml-1 text-[var(--dim)]">（古い値）</span>}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`${w.name}をウォッチリストから削除`}
                        onClick={() => removeWatch.mutate(w.code)}
                        className="mr-1 w-9 shrink-0 rounded text-lg text-[var(--dim)]"
                      >
                        ×
                      </button>
                    </li>
                  );
                })}
              </ul>
              <form
                className="px-3 py-2.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitCode();
                }}
              >
                <div className="flex gap-2">
                  <label htmlFor="add-code" className="sr-only">
                    追加する証券コード（4桁）
                  </label>
                  <input
                    id="add-code"
                    value={codeInput}
                    onChange={(e) => setCodeInput(e.target.value.replace(/[^\d]/g, "").slice(0, 4))}
                    placeholder="証券コード 4桁（例：9432）"
                    inputMode="numeric"
                    className="num min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--surface2)] px-2 text-base"
                  />
                  <button
                    type="submit"
                    disabled={addWatch.isPending}
                    className="rounded bg-[var(--accent)] px-4 font-semibold text-black disabled:opacity-50"
                  >
                    {addWatch.isPending ? "確認中…" : "追加"}
                  </button>
                </div>
                {codeError && (
                  <p role="alert" className="mt-1.5 text-sm text-[var(--up)]">
                    {codeError}
                  </p>
                )}
              </form>
            </section>

            <section
              aria-label="保有銘柄"
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
            >
              <h3 className="border-b border-[var(--border)] px-3 py-2 text-sm font-semibold">
                保有銘柄
              </h3>
              {(data?.positions ?? []).length === 0 ? (
                <p className="px-3 py-3 text-sm text-[var(--dim)]">
                  保有銘柄はありません。ウォッチリストから銘柄を選んで買ってみましょう。
                </p>
              ) : (
                <ul>
                  {(data?.positions ?? []).map((p) => {
                    const q = quoteMap.get(p.code);
                    const upl =
                      q?.price != null ? (q.price - p.avgCost) * p.shares : null;
                    const uplPct =
                      q?.price != null && p.avgCost !== 0
                        ? ((q.price - p.avgCost) / p.avgCost) * 100
                        : null;
                    return (
                      <li key={p.code} className="border-b border-[var(--border)] last:border-b-0">
                        <button
                          type="button"
                          onClick={() => setSelected(p.code)}
                          className="w-full px-3 py-2 text-left"
                        >
                          <span className="flex items-baseline justify-between gap-2">
                            <span className="truncate text-sm font-medium">
                              {p.name}
                              <span className="num ml-1.5 text-xs text-[var(--dim)]">{p.code}</span>
                            </span>
                            <span className={`num text-sm ${pnlClass(upl)}`}>
                              {upl != null ? yenSigned(upl) : "—"}
                              {uplPct != null && (
                                <span className="ml-1 text-xs">（{pctFmt(uplPct)}）</span>
                              )}
                            </span>
                          </span>
                          <span className="num mt-0.5 block text-xs text-[var(--dim)]">
                            {p.shares.toLocaleString("ja-JP")}株 ／ 平均取得 ¥{priceFmt(p.avgCost)}
                            {q?.price != null && <> ／ 現在値 ¥{priceFmt(q.price)}</>}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section
              aria-label="売買履歴"
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]"
            >
              <h3 className="border-b border-[var(--border)] px-3 py-2 text-sm font-semibold">
                売買履歴
              </h3>
              {(data?.trades ?? []).length === 0 ? (
                <p className="px-3 py-3 text-sm text-[var(--dim)]">まだ取引がありません。</p>
              ) : (
                <ul className="max-h-80 overflow-y-auto">
                  {(data?.trades ?? []).map((t: Trade) => (
                    <li
                      key={t.id}
                      className="border-b border-[var(--border)] px-3 py-2 last:border-b-0"
                    >
                      <span className="flex items-baseline gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] font-semibold text-white ${
                            t.side === "buy" ? "bg-[var(--up)]" : "bg-[var(--down)]"
                          }`}
                        >
                          {t.side === "buy" ? "買い" : "売り"}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-sm">
                          {t.name}
                          <span className="num ml-1.5 text-xs text-[var(--dim)]">{t.code}</span>
                        </span>
                        <span className="num text-xs text-[var(--dim)]">
                          {dateTimeJst(t.executedAt)}
                        </span>
                      </span>
                      <span className="num mt-0.5 block text-xs text-[var(--dim)]">
                        {t.shares.toLocaleString("ja-JP")}株 @ ¥{priceFmt(t.price)}（
                        {yen(t.price * t.shares)}）
                        {t.realizedPnl != null && (
                          <span className={`ml-1 ${pnlClass(t.realizedPnl)}`}>
                            実現 {yenSigned(t.realizedPnl)}
                          </span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section
              aria-label="リセット"
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-3"
            >
              {!confirmReset ? (
                <button
                  type="button"
                  onClick={() => setConfirmReset(true)}
                  className="w-full rounded bg-[var(--surface2)] px-3 text-sm text-[var(--dim)]"
                >
                  シミュレーターをリセット（現金100万円に戻す）
                </button>
              ) : (
                <div>
                  <p className="text-sm">
                    保有銘柄と売買履歴を消して、現金 ¥1,000,000 からやり直しますか？
                  </p>
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => reset.mutate()}
                      disabled={reset.isPending}
                      className="rounded bg-[var(--up)] px-3 font-semibold text-white disabled:opacity-50"
                    >
                      {reset.isPending ? "リセット中…" : "リセットする"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmReset(false)}
                      className="rounded bg-[var(--surface2)] px-3"
                    >
                      やめる
                    </button>
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      </main>

      {notice && (
        <div
          role="status"
          className="num fixed inset-x-3 bottom-3 z-10 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface2)] px-3 py-2.5 text-sm shadow-lg sm:inset-x-auto sm:right-4 sm:max-w-md"
        >
          {notice}
        </div>
      )}
    </div>
  );
}
