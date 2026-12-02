# Data Plan

## Context provenance
- `株の感覚を忘れないように、実際の株価推移に連動する仮想資金のデイトレシミュレーターを作ってほしい` (prior user statement, 2026-12-01; the core ask: real price movement, virtual money only)
- `できれば現在の推移を追って、お金だけを仮想のものを使うっていうやつ` (verbatim build request; intraday tracking against live-ish prices)
- Assistant proposal accepted by the user (`シミュレーターを作って`): 仮想資金100万円スタート・いつでもリセット可 / 銘柄は主要どころを最初から並べる（トヨタ、ソニーG、任天堂、三菱UFJ、ファストリ、ソフトバンクG、キーエンス）＋証券コードで追加可 / 売買は100株単位・成行のみ・今の価格で約定 / 分足チャート、保有銘柄、含み損益、実現損益、売買履歴
- `データや保存ファイルはgoogleドライブに自由に保存して良い` (user permission; not needed — portfolio state lives in the artifact's own DB, which is the durable store for a Space)
- Parent agent verified Yahoo Finance returns TSE intraday data keyless for 7203; builder re-verified independently below.

## Tested sources
### Yahoo Finance chart API (query1.finance.yahoo.com/v8/finance/chart/<code>.T)
**Used by**: getQuotes, getChart, buy, sell (execution price)
**Test command**: `curl -s -A "Mozilla/5.0" "https://query1.finance.yahoo.com/v8/finance/chart/7203.T?range=1d&interval=1m"` (also 6758.T, 7974.T, 9984.T; 5d/15m variant; bad symbol 9999.T)
**Sample output**: 7203.T meta regularMarketPrice 3422–3423 JPY, previousClose 3409, day high 3429 / low 3365, volume 9,813,900; 271 one-minute timestamps with close+volume arrays for range=1d&interval=1m; 124 points for range=5d&interval=15m; bad symbol returns `{chart:{result:null,error:{code:"Not Found"}}}` cleanly.
**Processing**: server action fetches per symbol, extracts meta (price, prevClose, day high/low, volume, regularMarketTime) and OHLCV arrays; quotes cached in DB with ~60s staleness while the client polls; chart ranges 1d/1m, 5d/15m, 1mo/1d. Prices are Yahoo's delayed feed — labeled in the UI as 遅延データ with the quote's as-of time.

### ctx.tool.finance_ticker (probed, rejected as primary)
**Test command**: probe-ctx snippet `ctx.tool.finance_ticker("7203.T", { interval: "1m" })`
**Sample output**: instrument price 3420 JPY, change +11, high 3429, low 3365, as_of set — but `history.points` was empty for interval 1m.
**Why rejected**: no intraday series means no chart; Yahoo chart API supplies both quote and series in one call. finance_ticker remains an acceptable fallback shape but is not wired.

## Long-term data behavior
- **Refresh policy**: fetch-on-open plus client polling (~60s) for quotes of watchlist + held symbols; server-side quote cache in ctx.db keyed by symbol with fetched_at; stale cache served with its as-of label when Yahoo fails.
- **Growth**: trades table grows one row per execution (user-paced, small); quote cache is one row per symbol, overwritten; chart series are fetched per view and not persisted.
- **Ordering**: trades newest first; positions by market value desc; watchlist in user order.
- **Time semantics**: quote times are the exchange's (Asia/Tokyo) regularMarketTime from Yahoo meta, rendered in JST; trade timestamps stored as instants, rendered viewer-local.

## Rejected approaches
- **Tried**: ctx.tool.finance_ticker for quotes+history
  **Why rejected**: 1m history points empty in probe; cannot draw the intraday chart.
- **Tried**: Google Drive as the portfolio store (user offered it)
  **Why rejected**: the artifact's own DB is the durable, transactional store; Drive adds latency and failure modes with no benefit for trade state. Nothing is written to Drive.

Imagery not needed: this is a data-dense trading terminal; the visuals are live charts and figures, not photos or illustration.
