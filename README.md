# Wallwatch: order-book wall trading tool

Finds the biggest resting orders ("walls") in a live order book and turns them into trade reads: support and resistance, book pressure, wall-to-wall setups and paper trades.

| | Crypto | Stocks & ETFs |
|---|---|---|
| Where | **[marckaz.github.io/wallwatch](https://marckaz.github.io/wallwatch/)** (or `node serve.mjs` → http://localhost:4900) | The Claude version, an artifact that reads your Robinhood connector |
| Markets | Every Kraken pair (~1,300, searchable) | 1,180 tickers from [iv-scanner](https://github.com/marckaz/iv-scanner) (watchlist + S&P 500, MidCap 400, popular options names, ETFs), plus any US ticker |
| Data | Kraken public WebSocket v2: level 2 book with 1000 levels per side, CRC32 checksum-verified, plus trades | Robinhood Level 2 snapshot and quote every 2.5 s (read only) |

The two run from one codebase. A page hosted on claude.ai can't open outside WebSockets, so crypto lives on GitHub Pages. A GitHub page can't reach your Robinhood connector, so stocks live in Claude. Pick the other kind of market in either version and it links you across.

## Features
- **Liquidity heatmap**: resting size per price over time (bids teal, asks red; brighter means bigger), with the mid-price line and trade bubbles. Hover to read a level. **Scroll on it to zoom** the price range.
- **Ranges** from ±0.25% to ±25%. The price grouping adjusts to about 200 bins per range, and you can override it.
- **Ladder with zoom**: −/+ groups 1× to 100× more price into each row, so you can see walls far above and below. Scroll the ladder to move up and down the book; *center* jumps back to price.
- **Walls**: a level counts as a wall when its size is at least N× the average level (slider, default 5×). A wall is confirmed once it lasts 3 seconds.
- **Wall events**: when a wall disappears, it's logged as **absorbed** (price traded into it) or **pulled** (cancelled before price got there, which can mean spoofing). There are also alerts when price reaches a wall, with optional sound.
- **Book read**: near-book imbalance plus wall pressure (size ÷ distance) gives a bias score.
- **Wall setups**: a long rests just above the nearest support wall, with the stop beyond the wall and the target in front of the opposing wall. Shorts mirror this. Each setup gets an R:R and an A/B/C grade.
- **Paper trades**: limit orders that fill, stop and target against live prints. If the wall under a pending order gets pulled, the order is cancelled. A scorecard is kept in localStorage.

## Limits
- Level 2 data gives the total size at each price, not how many separate orders make it up.
- Robinhood's book is a snapshot every 2.5 s, not a stream, and outside market hours it's thin.
- Fees and slippage are not modelled. Paper trading only: nothing is sent to any broker. Walls can be pulled at any moment, so this is a reading tool, not financial advice.
