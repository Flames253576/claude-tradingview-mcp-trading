/**
 * Claude + TradingView MCP — Automated Trading Bot
 *
 * Cloud mode: runs on Railway on a schedule. Pulls candle data direct from
 * Binance (free, no auth), calculates all indicators, runs safety check,
 * executes via BitGet if everything lines up.
 *
 * Local mode: run manually — node bot.js
 * Cloud mode: deploy to Railway, set env vars, Railway triggers on cron schedule
 */

import "dotenv/config";
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "fs";
import crypto from "crypto";
import { execSync } from "child_process";

// ─── Onboarding ───────────────────────────────────────────────────────────────

function checkOnboarding() {
  const required = ["BYBIT_API_KEY", "BYBIT_SECRET_KEY"];
  const missing = required.filter((k) => !process.env[k]);

  if (!existsSync(".env")) {
    console.log(
      "\n⚠️  No .env file found — opening it for you to fill in...\n",
    );
    writeFileSync(
      ".env",
      [
        "# Bybit credentials",
        "BYBIT_API_KEY=",
        "BYBIT_SECRET_KEY=",
        "",
        "# Trading config",
        "PORTFOLIO_VALUE_USD=1000",
        "MAX_TRADE_SIZE_USD=100",
        "MAX_TRADES_PER_DAY=3",
        "PAPER_TRADING=true",
        "SYMBOL=BTCUSDT",
        "TIMEFRAME=4H",
      ].join("\n") + "\n",
    );
    try {
      execSync("open .env");
    } catch {}
    console.log(
      "Fill in your Bybit credentials in .env then re-run: node bot.js\n",
    );
    process.exit(0);
  }

  if (missing.length > 0) {
    console.log(`\n⚠️  Missing credentials in .env: ${missing.join(", ")}`);
    console.log("Opening .env for you now...\n");
    try {
      execSync("open .env");
    } catch {}
    console.log("Add the missing values then re-run: node bot.js\n");
    process.exit(0);
  }

  // Always print the CSV location so users know where to find their trade log
  const csvPath = new URL("trades.csv", import.meta.url).pathname;
  console.log(`\n📄 Trade log: ${csvPath}`);
  console.log(
    `   Open in Google Sheets or Excel any time — or tell Claude to move it:\n` +
      `   "Move my trades.csv to ~/Desktop" or "Move it to my Documents folder"\n`,
  );
}

// ─── Config ────────────────────────────────────────────────────────────────

const CONFIG = {
  symbol: process.env.SYMBOL || "BTCUSDT",
  timeframe: process.env.TIMEFRAME || "4H",
  portfolioValue: parseFloat(process.env.PORTFOLIO_VALUE_USD || "1000"),
  maxTradeSizeUSD: parseFloat(process.env.MAX_TRADE_SIZE_USD || "100"),
  maxTradesPerDay: parseInt(process.env.MAX_TRADES_PER_DAY || "3"),
  paperTrading: process.env.PAPER_TRADING !== "false",
  tradeMode: process.env.TRADE_MODE || "spot",
  bybit: {
    apiKey: process.env.BYBIT_API_KEY,
    secretKey: process.env.BYBIT_SECRET_KEY,
    baseUrl: process.env.BYBIT_BASE_URL || "https://api.bybit.com",
    recvWindow: "5000",
  },
};

const LOG_FILE = "safety-check-log.json";

// ─── Logging ────────────────────────────────────────────────────────────────

function loadLog() {
  if (!existsSync(LOG_FILE)) return { trades: [] };
  return JSON.parse(readFileSync(LOG_FILE, "utf8"));
}

function saveLog(log) {
  writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
}

function countTodaysTrades(log) {
  const today = new Date().toISOString().slice(0, 10);
  return log.trades.filter(
    (t) => t.timestamp.startsWith(today) && t.orderPlaced,
  ).length;
}

// ─── Market Data ─────────────────────────────────────────────────────────────

async function fetchCandles(symbol, interval, limit = 100) {
  return fetchCandlesBybit(symbol, interval, limit);
}

async function fetchCandlesBybit(symbol, interval, limit) {
  const intervalMap = { "1m":"1","3m":"3","5m":"5","15m":"15","30m":"30","1H":"60","4H":"240","1D":"D","1W":"W" };
  const bybitInterval = intervalMap[interval] || "5";
  const url = `https://api.bybit.com/v5/market/kline?category=linear&symbol=${symbol}&interval=${bybitInterval}&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Bybit kline API error: ${res.status}`);
  const data = await res.json();
  if (data.retCode !== 0) throw new Error(`Bybit kline error: ${data.retMsg}`);
  // Bybit returns newest first — reverse to oldest first
  return data.result.list.reverse().map((k) => ({
    time: parseInt(k[0]),
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
  }));
}

// ─── Indicator Calculations ──────────────────────────────────────────────────

function calcEMA(closes, period) {
  const multiplier = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * multiplier + ema * (1 - multiplier);
  }
  return ema;
}

function calcRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0,
    losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// VWAP — session-based, resets at midnight UTC
function calcVWAP(candles) {
  const midnightUTC = new Date();
  midnightUTC.setUTCHours(0, 0, 0, 0);
  const sessionCandles = candles.filter((c) => c.time >= midnightUTC.getTime());
  if (sessionCandles.length === 0) return null;
  const cumTPV = sessionCandles.reduce(
    (sum, c) => sum + ((c.high + c.low + c.close) / 3) * c.volume,
    0,
  );
  const cumVol = sessionCandles.reduce((sum, c) => sum + c.volume, 0);
  return cumVol === 0 ? null : cumTPV / cumVol;
}

// ─── 15m ORB + 5m FVG Safety Check ──────────────────────────────────────────

function detectFVGTouchingRange(candles5m, orbHigh, orbLow) {
  // Scan recent 5m candles for a 3-candle FVG that touches the opening range
  // Bullish FVG: candle[i-1].high < candle[i+1].low, middle candle bullish, touches orbHigh
  // Bearish FVG: candle[i-1].low > candle[i+1].high, middle candle bearish, touches orbLow
  for (let i = 1; i < candles5m.length - 1; i++) {
    const c1 = candles5m[i - 1];
    const c2 = candles5m[i];
    const c3 = candles5m[i + 1];
    if (!c1 || !c2 || !c3) continue;

    const bullishFVG = c1.high < c3.low && c2.close > c2.open;
    const bearishFVG = c1.low > c3.high && c2.close < c2.open;

    if (bullishFVG) {
      // At least one candle inside range, at least one above orbHigh
      const touchesHigh = c1.close <= orbHigh || c2.low <= orbHigh || c3.low <= orbHigh;
      const breakHigh   = c2.close > orbHigh || c3.close > orbHigh;
      if (touchesHigh && breakHigh) {
        const fvgLow  = c1.high;  // bottom of gap
        const fvgHigh = c3.low;   // top of gap
        const limitEntry = (fvgLow + fvgHigh) / 2;
        const stopLoss   = c1.low;
        return { type: "bullish", fvgLow, fvgHigh, limitEntry, stopLoss, candleIdx: i };
      }
    }

    if (bearishFVG) {
      const touchesLow = c1.close >= orbLow || c2.high >= orbLow || c3.high >= orbLow;
      const breakLow   = c2.close < orbLow || c3.close < orbLow;
      if (touchesLow && breakLow) {
        const fvgHigh = c1.low;   // top of gap
        const fvgLow  = c3.high;  // bottom of gap
        const limitEntry = (fvgLow + fvgHigh) / 2;
        const stopLoss   = c1.high;
        return { type: "bearish", fvgLow, fvgHigh, limitEntry, stopLoss, candleIdx: i };
      }
    }
  }
  return null;
}

// Returns the active session config if we're in a valid trading window
function getActiveSession(candles5m, now) {
  const todayUTC = now.toISOString().slice(0, 10);

  const sessions = [
    {
      name: "London",
      // 8:00 AM London = 07:00 UTC (BST/summer) or 08:00 UTC (GMT/winter)
      opens: [
        new Date(`${todayUTC}T07:00:00.000Z`).getTime(), // BST (Apr–Oct)
        new Date(`${todayUTC}T08:00:00.000Z`).getTime(), // GMT (Nov–Mar)
      ],
      windowMins: 120, // 8:00–10:00 AM London
    },
    {
      name: "New York",
      // 9:30 AM EST = 13:30 UTC (EDT) or 14:30 UTC (EST)
      opens: [
        new Date(`${todayUTC}T13:30:00.000Z`).getTime(), // EDT (Mar–Nov)
        new Date(`${todayUTC}T14:30:00.000Z`).getTime(), // EST (Nov–Mar)
      ],
      windowMins: 135, // 9:30–12:00 PM EST
    },
  ];

  for (const session of sessions) {
    for (const openTime of session.opens) {
      const orbEnd   = openTime + 15 * 60000; // 15m candle closes
      const winClose = openTime + (session.windowMins + 15) * 60000;

      // ORB candle must exist in data
      const orbCandle = candles5m.find(
        (c) => c.time >= openTime && c.time < openTime + 15 * 60000,
      );
      if (!orbCandle) continue;

      const orbComplete    = now.getTime() >= orbEnd;
      const beforeDeadline = now.getTime() < winClose;

      if (orbComplete && beforeDeadline) {
        const orbCandles = candles5m.filter(
          (c) => c.time >= openTime && c.time < orbEnd,
        );
        return {
          name: session.name,
          openTime,
          orbEnd,
          winClose,
          orbHigh: Math.max(...orbCandles.map((c) => c.high)),
          orbLow:  Math.min(...orbCandles.map((c) => c.low)),
          sessionCandles: candles5m.filter((c) => c.time >= orbEnd),
        };
      }
    }
  }
  return null;
}

function runSafetyCheck(candles5m, rules) {
  const results = [];

  const check = (label, required, actual, pass) => {
    results.push({ label, required, actual, pass });
    const icon = pass ? "✅" : "🚫";
    console.log(`  ${icon} ${label}`);
    console.log(`     Required: ${required} | Actual: ${actual}`);
  };

  console.log("\n── Safety Check (15m ORB + 5m FVG) ─────────────────────\n");

  const now = new Date();
  const session = getActiveSession(candles5m, now);

  // ── Check 1: Active trading session
  check(
    "Active trading session (London 8–10am / New York 9:45am–12pm)",
    "Yes",
    session ? `Yes — ${session.name} session` : "No active session right now",
    session !== null,
  );

  if (!session) {
    return { results, allPass: false, side: null, fvg: null };
  }

  console.log(`\n  Session: ${session.name}`);
  console.log(`  Opening Range (15m): High $${session.orbHigh.toFixed(2)} | Low $${session.orbLow.toFixed(2)}\n`);

  // ── Check 2: FVG touching the opening range on 5m chart
  const fvg = detectFVGTouchingRange(session.sessionCandles, session.orbHigh, session.orbLow);

  check(
    "5m Fair Value Gap touching opening range",
    "3-candle FVG with one body inside range, one outside",
    fvg
      ? `${fvg.type.toUpperCase()} FVG — entry $${fvg.limitEntry.toFixed(2)}, SL $${fvg.stopLoss.toFixed(2)}`
      : "No valid FVG found yet",
    fvg !== null,
  );

  const side = fvg ? (fvg.type === "bullish" ? "long" : "short") : null;

  if (side) {
    const riskPerUnit = Math.abs(fvg.limitEntry - fvg.stopLoss);
    const target = fvg.type === "bullish"
      ? fvg.limitEntry + riskPerUnit * 2
      : fvg.limitEntry - riskPerUnit * 2;
    console.log(`\n  Bias: ${side.toUpperCase()}`);
    console.log(`  Limit entry:  $${fvg.limitEntry.toFixed(2)}`);
    console.log(`  Stop loss:    $${fvg.stopLoss.toFixed(2)}`);
    console.log(`  Target (2:1): $${target.toFixed(2)}`);
    console.log(`  Risk per unit: $${riskPerUnit.toFixed(2)}`);
  } else {
    console.log(`\n  Bias: NEUTRAL — waiting for valid FVG setup`);
  }

  const allPass = results.every((r) => r.pass);
  return { results, allPass, side, fvg };
}

// ─── Trade Limits ────────────────────────────────────────────────────────────

function checkTradeLimits(log) {
  const todayCount = countTodaysTrades(log);

  console.log("\n── Trade Limits ─────────────────────────────────────────\n");

  if (todayCount >= CONFIG.maxTradesPerDay) {
    console.log(
      `🚫 Max trades per day reached: ${todayCount}/${CONFIG.maxTradesPerDay}`,
    );
    return false;
  }

  console.log(
    `✅ Trades today: ${todayCount}/${CONFIG.maxTradesPerDay} — within limit`,
  );

  const tradeSize = Math.min(
    CONFIG.portfolioValue * 0.30,
    CONFIG.maxTradeSizeUSD,
  );

  if (tradeSize > CONFIG.maxTradeSizeUSD) {
    console.log(
      `🚫 Trade size $${tradeSize.toFixed(2)} exceeds max $${CONFIG.maxTradeSizeUSD}`,
    );
    return false;
  }

  console.log(
    `✅ Trade size: $${tradeSize.toFixed(2)} — within max $${CONFIG.maxTradeSizeUSD}`,
  );

  return true;
}

// ─── Bybit Execution ─────────────────────────────────────────────────────────

function signBybit(timestamp, body = "") {
  const message = `${timestamp}${CONFIG.bybit.apiKey}${CONFIG.bybit.recvWindow}${body}`;
  return crypto
    .createHmac("sha256", CONFIG.bybit.secretKey)
    .update(message)
    .digest("hex");
}

async function placeBybitOrder(symbol, side, sizeUSD, price) {
  const quantity = (sizeUSD / price).toFixed(6);
  const timestamp = Date.now().toString();
  const path = "/v5/order/create";

  const bodyObj = {
    category: CONFIG.tradeMode === "spot" ? "spot" : "linear",
    symbol,
    side: side === "buy" ? "Buy" : "Sell",
    orderType: "Market",
    qty: quantity,
    ...(CONFIG.tradeMode === "spot" && { marketUnit: "baseCoin" }),
  };

  const body = JSON.stringify(bodyObj);
  const signature = signBybit(timestamp, body);

  const res = await fetch(`${CONFIG.bybit.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-BAPI-API-KEY": CONFIG.bybit.apiKey,
      "X-BAPI-SIGN": signature,
      "X-BAPI-TIMESTAMP": timestamp,
      "X-BAPI-RECV-WINDOW": CONFIG.bybit.recvWindow,
    },
    body,
  });

  const data = await res.json();
  if (data.retCode !== 0) {
    throw new Error(`Bybit order failed: ${data.retMsg}`);
  }

  return data.result;
}

// ─── Tax CSV Logging ─────────────────────────────────────────────────────────

const CSV_FILE = "trades.csv";

// Always ensure trades.csv exists with headers — open it in Excel/Sheets any time
function initCsv() {
  if (!existsSync(CSV_FILE)) {
    const funnyNote = `,,,,,,,,,,,"NOTE","Hey, if you're at this stage of the video, you must be enjoying it... perhaps you could hit subscribe now? :)"`;
    writeFileSync(CSV_FILE, CSV_HEADERS + "\n" + funnyNote + "\n");
    console.log(
      `📄 Created ${CSV_FILE} — open in Google Sheets or Excel to track trades.`,
    );
  }
}
const CSV_HEADERS = [
  "Date",
  "Time (UTC)",
  "Exchange",
  "Symbol",
  "Side",
  "Quantity",
  "Price",
  "Total USD",
  "Fee (est.)",
  "Net Amount",
  "Order ID",
  "Mode",
  "Notes",
].join(",");

function writeTradeCsv(logEntry) {
  const now = new Date(logEntry.timestamp);
  const date = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 19);

  let side = "";
  let quantity = "";
  let totalUSD = "";
  let fee = "";
  let netAmount = "";
  let orderId = "";
  let mode = "";
  let notes = "";

  if (!logEntry.allPass) {
    const failed = logEntry.conditions
      .filter((c) => !c.pass)
      .map((c) => c.label)
      .join("; ");
    mode = "BLOCKED";
    orderId = "BLOCKED";
    notes = `Failed: ${failed}`;
  } else if (logEntry.paperTrading) {
    side = "BUY";
    quantity = (logEntry.tradeSize / logEntry.price).toFixed(6);
    totalUSD = logEntry.tradeSize.toFixed(2);
    fee = (logEntry.tradeSize * 0.001).toFixed(4);
    netAmount = (logEntry.tradeSize - parseFloat(fee)).toFixed(2);
    orderId = logEntry.orderId || "";
    mode = "PAPER";
    notes = "All conditions met";
  } else {
    side = "BUY";
    quantity = (logEntry.tradeSize / logEntry.price).toFixed(6);
    totalUSD = logEntry.tradeSize.toFixed(2);
    fee = (logEntry.tradeSize * 0.001).toFixed(4);
    netAmount = (logEntry.tradeSize - parseFloat(fee)).toFixed(2);
    orderId = logEntry.orderId || "";
    mode = "LIVE";
    notes = logEntry.error ? `Error: ${logEntry.error}` : "All conditions met";
  }

  const row = [
    date,
    time,
    "Bybit",
    logEntry.symbol,
    side,
    quantity,
    logEntry.price.toFixed(2),
    totalUSD,
    fee,
    netAmount,
    orderId,
    mode,
    `"${notes}"`,
  ].join(",");

  if (!existsSync(CSV_FILE)) {
    writeFileSync(CSV_FILE, CSV_HEADERS + "\n");
  }

  appendFileSync(CSV_FILE, row + "\n");
  console.log(`Tax record saved → ${CSV_FILE}`);
}

// Tax summary command: node bot.js --tax-summary
function generateTaxSummary() {
  if (!existsSync(CSV_FILE)) {
    console.log("No trades.csv found — no trades have been recorded yet.");
    return;
  }

  const lines = readFileSync(CSV_FILE, "utf8").trim().split("\n");
  const rows = lines.slice(1).map((l) => l.split(","));

  const live = rows.filter((r) => r[11] === "LIVE");
  const paper = rows.filter((r) => r[11] === "PAPER");
  const blocked = rows.filter((r) => r[11] === "BLOCKED");

  const totalVolume = live.reduce((sum, r) => sum + parseFloat(r[7] || 0), 0);
  const totalFees = live.reduce((sum, r) => sum + parseFloat(r[8] || 0), 0);

  console.log("\n── Tax Summary ──────────────────────────────────────────\n");
  console.log(`  Total decisions logged : ${rows.length}`);
  console.log(`  Live trades executed   : ${live.length}`);
  console.log(`  Paper trades           : ${paper.length}`);
  console.log(`  Blocked by safety check: ${blocked.length}`);
  console.log(`  Total volume (USD)     : $${totalVolume.toFixed(2)}`);
  console.log(`  Total fees paid (est.) : $${totalFees.toFixed(4)}`);
  console.log(`\n  Full record: ${CSV_FILE}`);
  console.log("─────────────────────────────────────────────────────────\n");
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function run() {
  checkOnboarding();
  initCsv();
  console.log("═══════════════════════════════════════════════════════════");
  console.log("  Claude Trading Bot");
  console.log(`  ${new Date().toISOString()}`);
  console.log(
    `  Mode: ${CONFIG.paperTrading ? "📋 PAPER TRADING" : "🔴 LIVE TRADING"}`,
  );
  console.log("═══════════════════════════════════════════════════════════");

  // Load strategy
  const rules = JSON.parse(readFileSync("rules.json", "utf8"));
  console.log(`\nStrategy: ${rules.strategy.name}`);
  console.log(`Symbol: ${CONFIG.symbol} | Timeframe: ${CONFIG.timeframe}`);

  // Load log and check daily limits
  const log = loadLog();
  const withinLimits = checkTradeLimits(log);
  if (!withinLimits) {
    console.log("\nBot stopping — trade limits reached for today.");
    return;
  }

  // Fetch 5-minute candle data for 15m ORB + 5m FVG strategy
  console.log("\n── Fetching market data from Binance ───────────────────\n");
  const candles = await fetchCandles(CONFIG.symbol, "5m", 500);
  const price = candles[candles.length - 1].close;
  console.log(`  Current price: $${price.toFixed(2)}`);
  console.log(`  Candles loaded: ${candles.length} x 5m`);
  console.log(`  Latest candle: ${new Date(candles[candles.length - 1].time).toISOString()}`);

  // Run 15m ORB + 5m FVG safety check
  const { results, allPass, side, fvg } = runSafetyCheck(candles, rules);

  // Calculate position size
  const tradeSize = Math.min(
    CONFIG.portfolioValue * 0.30,
    CONFIG.maxTradeSizeUSD,
  );

  // Decision
  console.log("\n── Decision ─────────────────────────────────────────────\n");

  const logEntry = {
    timestamp: new Date().toISOString(),
    symbol: CONFIG.symbol,
    timeframe: "1m",
    price,
    indicators: { strategy: "ORB-FVG" },
    conditions: results,
    allPass,
    tradeSize,
    orderPlaced: false,
    orderId: null,
    paperTrading: CONFIG.paperTrading,
    limits: {
      maxTradeSizeUSD: CONFIG.maxTradeSizeUSD,
      maxTradesPerDay: CONFIG.maxTradesPerDay,
      tradesToday: countTodaysTrades(log),
    },
  };

  if (!allPass) {
    const failed = results.filter((r) => !r.pass).map((r) => r.label);
    console.log(`🚫 TRADE BLOCKED`);
    console.log(`   Failed conditions:`);
    failed.forEach((f) => console.log(`   - ${f}`));
  } else {
    console.log(`✅ ALL CONDITIONS MET`);

    if (CONFIG.paperTrading) {
      console.log(
        `\n📋 PAPER TRADE — would buy ${CONFIG.symbol} ~$${tradeSize.toFixed(2)} at market`,
      );
      console.log(`   (Set PAPER_TRADING=false in .env to place real orders)`);
      logEntry.orderPlaced = true;
      logEntry.orderId = `PAPER-${Date.now()}`;
    } else {
      console.log(
        `\n🔴 PLACING LIVE ORDER — $${tradeSize.toFixed(2)} BUY ${CONFIG.symbol}`,
      );
      try {
        const order = await placeBybitOrder(
          CONFIG.symbol,
          "buy",
          tradeSize,
          price,
        );
        logEntry.orderPlaced = true;
        logEntry.orderId = order.orderId;
        console.log(`✅ ORDER PLACED — ${order.orderId}`);
      } catch (err) {
        console.log(`❌ ORDER FAILED — ${err.message}`);
        logEntry.error = err.message;
      }
    }
  }

  // Save decision log
  log.trades.push(logEntry);
  saveLog(log);
  console.log(`\nDecision log saved → ${LOG_FILE}`);

  // Write tax CSV row for every run (executed, paper, or blocked)
  writeTradeCsv(logEntry);

  console.log("═══════════════════════════════════════════════════════════\n");
}

if (process.argv.includes("--tax-summary")) {
  generateTaxSummary();
} else {
  run().catch((err) => {
    console.error("Bot error:", err);
    process.exit(1);
  });
}
