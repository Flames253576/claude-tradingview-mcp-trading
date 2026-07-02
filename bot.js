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
import nodemailer from "nodemailer";

// ─── Onboarding ───────────────────────────────────────────────────────────────

function checkOnboarding() {
  const required = ["BYBIT_API_KEY", "BYBIT_SECRET_KEY"];
  const missing = required.filter((k) => !process.env[k]);

  // On Railway, env vars are injected directly — no .env file exists
  const isCloud = !!process.env.RAILWAY_ENVIRONMENT;

  if (!isCloud && !existsSync(".env")) {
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
    console.error(`\n❌ Missing credentials: ${missing.join(", ")}`);
    if (!isCloud) {
      try { execSync("open .env"); } catch {}
      console.log("Add the missing values then re-run: node bot.js\n");
    }
    process.exit(1);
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

const FAST_PERIOD = parseInt(process.env.FAST_EMA || "9");
const SLOW_PERIOD = parseInt(process.env.SLOW_EMA || "21");
const RSI_PERIOD = parseInt(process.env.RSI_PERIOD || "14");
const RSI_OVERBOUGHT = parseInt(process.env.RSI_OVERBOUGHT || "70");
const RSI_OVERSOLD = parseInt(process.env.RSI_OVERSOLD || "30");
const MACD_FAST   = parseInt(process.env.MACD_FAST   || "12");
const MACD_SLOW   = parseInt(process.env.MACD_SLOW   || "26");
const MACD_SIGNAL = parseInt(process.env.MACD_SIGNAL || "9");

const LOG_FILE = "safety-check-log.json";
const POSITIONS_FILE = "positions.json";

// ─── Position Tracking ───────────────────────────────────────────────────────

function loadPositions() {
  if (!existsSync(POSITIONS_FILE)) return [];
  return JSON.parse(readFileSync(POSITIONS_FILE, "utf8"));
}

function savePositions(positions) {
  writeFileSync(POSITIONS_FILE, JSON.stringify(positions, null, 2));
}

async function checkOpenPositions(currentPrice) {
  const positions = loadPositions();
  if (positions.length === 0) return;

  console.log(`\n── Open Positions Check ─────────────────────────────────\n`);

  const remaining = [];

  for (const pos of positions) {
    const isLong = pos.side === "long";
    let fullyClose = false;

    // ── TP1 check (50% close, SL → breakeven) ──
    if (!pos.tp1Hit) {
      const hitTP1 = isLong ? currentPrice >= pos.tp1 : currentPrice <= pos.tp1;
      if (hitTP1) {
        pos.tp1Hit = true;
        const halfQty = pos.quantity / 2;
        const pnl = isLong
          ? (pos.tp1 - pos.entryPrice) * halfQty
          : (pos.entryPrice - pos.tp1) * halfQty;
        const fee = pos.tp1 * halfQty * 0.001;
        const netPnl = pnl - fee;
        console.log(`  ✅ ${pos.symbol} TP1 hit @ $${pos.tp1.toFixed(2)} — closed 50% | P&L: +$${netPnl.toFixed(2)}`);
        pos.stopLoss = pos.entryPrice;
        console.log(`  🔒 SL moved to breakeven: $${pos.stopLoss.toFixed(2)}`);
        await sendEmail(
          `✅ TP1 hit — ${pos.symbol}`,
          `TP1 hit @ $${pos.tp1.toFixed(2)}\n\nSymbol : ${pos.symbol}\nSide   : ${pos.side.toUpperCase()}\nEntry  : $${pos.entryPrice.toFixed(2)}\nClosed : 50% of position\nP&L    : +$${netPnl.toFixed(2)}\nSL moved to breakeven: $${pos.stopLoss.toFixed(2)}\nTime   : ${new Date().toISOString()}`
        );
        if (!pos.paperTrading) {
          try {
            await placeBybitOrder(pos.symbol, isLong ? "sell" : "buy", halfQty * pos.tp1, pos.tp1);
          } catch (err) {
            console.log(`  ⚠️  TP1 close order failed: ${err.message}`);
          }
        }
        writeExitCsv(pos, pos.tp1, "TP1", netPnl, halfQty);
      }
    }

    // ── TP2 check (remaining 50% close) ──
    if (pos.tp1Hit && !pos.tp2Hit) {
      const hitTP2 = isLong ? currentPrice >= pos.tp2 : currentPrice <= pos.tp2;
      if (hitTP2) {
        pos.tp2Hit = true;
        const halfQty = pos.quantity / 2;
        const pnl = isLong
          ? (pos.tp2 - pos.entryPrice) * halfQty
          : (pos.entryPrice - pos.tp2) * halfQty;
        const fee = pos.tp2 * halfQty * 0.001;
        const netPnl = pnl - fee;
        console.log(`  ✅ ${pos.symbol} TP2 hit @ $${pos.tp2.toFixed(2)} — closed remaining 50% | P&L: +$${netPnl.toFixed(2)}`);
        await sendEmail(
          `✅ TP2 hit — ${pos.symbol} (position closed)`,
          `TP2 hit @ $${pos.tp2.toFixed(2)}\n\nSymbol : ${pos.symbol}\nSide   : ${pos.side.toUpperCase()}\nEntry  : $${pos.entryPrice.toFixed(2)}\nClosed : remaining 50% of position\nP&L    : +$${netPnl.toFixed(2)}\nTime   : ${new Date().toISOString()}`
        );
        if (!pos.paperTrading) {
          try {
            await placeBybitOrder(pos.symbol, isLong ? "sell" : "buy", halfQty * pos.tp2, pos.tp2);
          } catch (err) {
            console.log(`  ⚠️  TP2 close order failed: ${err.message}`);
          }
        }
        writeExitCsv(pos, pos.tp2, "TP2", netPnl, halfQty);
        fullyClose = true;
      }
    }

    if (fullyClose) continue;

    // ── SL check ──
    const hitSL = isLong ? currentPrice <= pos.stopLoss : currentPrice >= pos.stopLoss;
    if (hitSL) {
      const remainQty = pos.tp1Hit ? pos.quantity / 2 : pos.quantity;
      const pnl = isLong
        ? (pos.stopLoss - pos.entryPrice) * remainQty
        : (pos.entryPrice - pos.stopLoss) * remainQty;
      const fee = pos.stopLoss * remainQty * 0.001;
      const netPnl = pnl - fee;
      const label = pos.tp1Hit ? "SL (breakeven)" : "SL";
      console.log(`  🛑 ${pos.symbol} ${label} hit @ $${pos.stopLoss.toFixed(2)} | P&L: ${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)}`);
      await sendEmail(
        `🛑 ${label} hit — ${pos.symbol} (position closed)`,
        `${label} hit @ $${pos.stopLoss.toFixed(2)}\n\nSymbol : ${pos.symbol}\nSide   : ${pos.side.toUpperCase()}\nEntry  : $${pos.entryPrice.toFixed(2)}\nClosed : ${pos.tp1Hit ? "remaining 50%" : "full position"}\nP&L    : ${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)}\nTime   : ${new Date().toISOString()}`
      );
      if (!pos.paperTrading) {
        try {
          await placeBybitOrder(pos.symbol, isLong ? "sell" : "buy", remainQty * pos.stopLoss, pos.stopLoss);
        } catch (err) {
          console.log(`  ⚠️  SL close order failed: ${err.message}`);
        }
      }
      writeExitCsv(pos, pos.stopLoss, label, netPnl, remainQty);
      continue;
    }

    // ── Still open ──
    const tp = pos.tp1Hit ? pos.tp2 : pos.tp1;
    const tpLabel = pos.tp1Hit ? "TP2" : "TP1";
    const distToTP = isLong ? tp - currentPrice : currentPrice - tp;
    const distToSL = isLong ? currentPrice - pos.stopLoss : pos.stopLoss - currentPrice;
    console.log(`  📊 ${pos.symbol} OPEN [${pos.tp1Hit ? "TP1 done, waiting TP2" : "waiting TP1"}] — Price $${currentPrice.toFixed(2)} | ${tpLabel} $${tp.toFixed(2)} (+$${distToTP.toFixed(2)}) | SL $${pos.stopLoss.toFixed(2)} (-$${distToSL.toFixed(2)})`);
    remaining.push(pos);
  }

  savePositions(remaining);
}

function saveOpenPosition(symbol, side, entryPrice, stopLoss, tp1, tp2, quantity, orderId, paperTrading) {
  const positions = loadPositions();
  positions.push({ symbol, side, entryPrice, stopLoss, tp1, tp2, tp1Hit: false, tp2Hit: false, quantity, orderId, paperTrading, openedAt: new Date().toISOString() });
  savePositions(positions);
  console.log(`  Position saved → ${POSITIONS_FILE} (TP1 $${tp1.toFixed(2)} | TP2 $${tp2.toFixed(2)} | SL $${stopLoss.toFixed(2)})`);
}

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

// ─── Reversal Divergence Safety Check ────────────────────────────────────────

function calcEMAArray(closes, period) {
  const result = closes.map(() => null);
  if (closes.length < period) return result;
  const multiplier = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  result[period - 1] = ema;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * multiplier + ema * (1 - multiplier);
    result[i] = ema;
  }
  return result;
}

function calcMACD(closes, fast = MACD_FAST, slow = MACD_SLOW, signal = MACD_SIGNAL) {
  const fastEMAs = calcEMAArray(closes, fast);
  const slowEMAs = calcEMAArray(closes, slow);

  const macdValues = closes.map((_, i) =>
    fastEMAs[i] != null && slowEMAs[i] != null ? fastEMAs[i] - slowEMAs[i] : null
  );

  const macdNonNull = macdValues.filter((v) => v != null);
  if (macdNonNull.length < signal) return null;

  const signalEMAs = calcEMAArray(macdNonNull, signal);
  const macdLine   = macdNonNull[macdNonNull.length - 1];
  const signalLine = signalEMAs[signalEMAs.length - 1];
  if (signalLine == null) return null;

  return { line: macdLine, signal: signalLine, histogram: macdLine - signalLine };
}

function calcRSIArray(closes, period = 14) {
  const result = closes.map(() => null);
  if (closes.length < period + 1) return result;

  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) avgGain += diff; else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;

  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
    result[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }

  return result;
}

function findSwingHighs(candles, lookback = 3) {
  const highs = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    const h = candles[i].high;
    let isSwing = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j !== i && candles[j].high >= h) { isSwing = false; break; }
    }
    if (isSwing) highs.push(i);
  }
  return highs;
}

function findSwingLows(candles, lookback = 3) {
  const lows = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    const l = candles[i].low;
    let isSwing = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j !== i && candles[j].low <= l) { isSwing = false; break; }
    }
    if (isSwing) lows.push(i);
  }
  return lows;
}

function detectDivergence(candles, rsiArray) {
  const SWING_LOOKBACK = 3;
  const DIVERGENCE_WINDOW = 30;
  const recentStart = candles.length - DIVERGENCE_WINDOW;

  const recentHighs = findSwingHighs(candles, SWING_LOOKBACK).filter((i) => i >= recentStart);
  const recentLows  = findSwingLows(candles, SWING_LOOKBACK).filter((i) => i >= recentStart);

  // Bearish divergence: price higher high, RSI lower high
  if (recentHighs.length >= 2) {
    const h1 = recentHighs[recentHighs.length - 2];
    const h2 = recentHighs[recentHighs.length - 1];
    if (rsiArray[h1] != null && rsiArray[h2] != null) {
      const priceMadeHigherHigh = candles[h2].high > candles[h1].high;
      const rsiMadeLowerHigh    = rsiArray[h2] < rsiArray[h1];
      if (priceMadeHigherHigh && rsiMadeLowerHigh) {
        return {
          type: "bearish",
          swingCandle: candles[h2],
          pricePoint1: candles[h1].high, pricePoint2: candles[h2].high,
          rsiPoint1: rsiArray[h1],       rsiPoint2: rsiArray[h2],
        };
      }
    }
  }

  // Bullish divergence: price lower low, RSI higher low
  if (recentLows.length >= 2) {
    const l1 = recentLows[recentLows.length - 2];
    const l2 = recentLows[recentLows.length - 1];
    if (rsiArray[l1] != null && rsiArray[l2] != null) {
      const priceMadeLowerLow  = candles[l2].low < candles[l1].low;
      const rsiMadeHigherLow   = rsiArray[l2] > rsiArray[l1];
      if (priceMadeLowerLow && rsiMadeHigherLow) {
        return {
          type: "bullish",
          swingCandle: candles[l2],
          pricePoint1: candles[l1].low, pricePoint2: candles[l2].low,
          rsiPoint1: rsiArray[l1],      rsiPoint2: rsiArray[l2],
        };
      }
    }
  }

  return null;
}

function runSafetyCheck(candles) {
  const results = [];

  const check = (label, required, actual, pass) => {
    results.push({ label, required, actual, pass });
    console.log(`  ${pass ? "✅" : "🚫"} ${label}`);
    console.log(`     Required: ${required} | Actual: ${actual}`);
  };

  console.log("\n── Safety Check (Reversal Divergence) ───────────────────\n");

  const closes  = candles.map((c) => c.close);
  const rsiArray = calcRSIArray(closes, RSI_PERIOD);
  const currentRSI = rsiArray[rsiArray.length - 1];
  const macd = calcMACD(closes);

  console.log(`  RSI(${RSI_PERIOD}): ${currentRSI?.toFixed(1) ?? "N/A"}`);
  if (macd) console.log(`  MACD: ${macd.line.toFixed(2)} | Signal: ${macd.signal.toFixed(2)} | Hist: ${macd.histogram.toFixed(2)}\n`);

  const divergence = detectDivergence(candles, rsiArray);

  check(
    "RSI Divergence on recent swing points",
    "Bullish or bearish divergence in last 30 candles",
    divergence
      ? `${divergence.type.toUpperCase()} — price ${divergence.type === "bearish" ? "higher high" : "lower low"} ($${divergence.pricePoint2.toFixed(2)}) vs RSI ${divergence.type === "bearish" ? "lower high" : "higher low"} (${divergence.rsiPoint2.toFixed(1)})`
      : "No divergence detected in last 30 candles",
    divergence !== null,
  );

  let side = null;
  let entryPrice = null;
  let stopLoss = null;
  let takeProfit = null;
  let tp1 = null;
  let tp2 = null;

  if (divergence) {
    side = divergence.type === "bullish" ? "long" : "short";

    const macdPass = macd !== null && (side === "long" ? macd.histogram > 0 || macd.line > macd.signal : macd.histogram < 0 || macd.line < macd.signal);
    check(
      `MACD(${MACD_FAST},${MACD_SLOW},${MACD_SIGNAL}) momentum confirmation`,
      side === "long" ? "Histogram > 0 or MACD line > Signal (turning up)" : "Histogram < 0 or MACD line < Signal (turning down)",
      macd ? `Hist ${macd.histogram.toFixed(2)} | MACD ${macd.line.toFixed(2)} vs Signal ${macd.signal.toFixed(2)}` : "N/A",
      macdPass,
    );

    const rsiPass = currentRSI !== null && (side === "long" ? currentRSI < RSI_OVERBOUGHT : currentRSI > RSI_OVERSOLD);
    check(
      `RSI(${RSI_PERIOD}) not at extreme`,
      side === "long" ? `RSI < ${RSI_OVERBOUGHT} (room to rally)` : `RSI > ${RSI_OVERSOLD} (room to fall)`,
      currentRSI !== null ? `RSI = ${currentRSI.toFixed(1)}` : "N/A",
      rsiPass,
    );

    entryPrice = candles[candles.length - 1].close;

    if (side === "long") {
      stopLoss   = divergence.swingCandle.low * 0.999;
      tp1        = entryPrice + (entryPrice - stopLoss) * 1;
      tp2        = entryPrice + (entryPrice - stopLoss) * 2;
    } else {
      stopLoss   = divergence.swingCandle.high * 1.001;
      tp1        = entryPrice - (stopLoss - entryPrice) * 1;
      tp2        = entryPrice - (stopLoss - entryPrice) * 2;
    }

    const risk = Math.abs(entryPrice - stopLoss);
    console.log(`\n  Bias: ${side.toUpperCase()}`);
    console.log(`  Divergence: ${divergence.type.toUpperCase()}`);
    console.log(`  Entry (market):  $${entryPrice.toFixed(2)}`);
    console.log(`  Stop loss:       $${stopLoss.toFixed(2)}`);
    console.log(`  TP1 (1:1 R:R):   $${tp1.toFixed(2)}  → close 50%, move SL to entry`);
    console.log(`  TP2 (2:1 R:R):   $${tp2.toFixed(2)}  → close remaining 50%`);
    console.log(`  Risk per unit:   $${risk.toFixed(2)}`);
  } else {
    console.log("\n  Bias: NEUTRAL — no divergence detected in last 30 candles");
  }

  const allPass = results.every((r) => r.pass);
  return { results, allPass, side, entryPrice, stopLoss, tp1, tp2 };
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

async function placeBybitOrder(symbol, side, sizeUSD, price, orderType = "Market") {
  const quantity = (sizeUSD / price).toFixed(6);
  const timestamp = Date.now().toString();
  const path = "/v5/order/create";

  const bodyObj = {
    category: CONFIG.tradeMode === "spot" ? "spot" : "linear",
    symbol,
    side: side === "buy" ? "Buy" : "Sell",
    orderType: orderType === "Limit" ? "Limit" : "Market",
    qty: quantity,
    ...(orderType === "Limit" && { price: price.toFixed(2), timeInForce: "GTC" }),
    ...(orderType !== "Limit" && CONFIG.tradeMode === "spot" && { marketUnit: "baseCoin" }),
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
    side = logEntry.side === "long" ? "BUY" : "SELL";
    quantity = (logEntry.tradeSize / logEntry.price).toFixed(6);
    totalUSD = logEntry.tradeSize.toFixed(2);
    fee = (logEntry.tradeSize * 0.001).toFixed(4);
    netAmount = (logEntry.tradeSize - parseFloat(fee)).toFixed(2);
    orderId = logEntry.orderId || "";
    mode = "PAPER";
    notes = "All conditions met";
  } else {
    side = logEntry.side === "long" ? "BUY" : "SELL";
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

function writeExitCsv(pos, exitPrice, exitReason, netPnl, qty) {
  const closeQty = qty ?? pos.quantity;
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const time = now.toISOString().slice(11, 19);
  const totalUSD = (exitPrice * closeQty).toFixed(2);
  const fee = (exitPrice * closeQty * 0.001).toFixed(4);
  const mode = pos.paperTrading ? "PAPER" : "LIVE";
  const side = pos.side === "long" ? "SELL" : "BUY";
  const notes = `${exitReason} hit — P&L: ${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)} | Entry $${pos.entryPrice.toFixed(2)}`;

  const row = [
    date, time, "Bybit", pos.symbol, side,
    closeQty.toFixed(6), exitPrice.toFixed(2),
    totalUSD, fee, (parseFloat(totalUSD) - parseFloat(fee)).toFixed(2),
    pos.orderId || "", mode, `"${notes}"`,
  ].join(",");

  if (!existsSync(CSV_FILE)) writeFileSync(CSV_FILE, CSV_HEADERS + "\n");
  appendFileSync(CSV_FILE, row + "\n");
  console.log(`Exit logged → ${CSV_FILE} | ${notes}`);
}

// Tax summary command: node bot.js --tax-summary
function generateTaxSummary() {
  if (!existsSync(CSV_FILE)) {
    console.log("No trades.csv found — no trades have been recorded yet.");
    return;
  }

  const lines = readFileSync(CSV_FILE, "utf8").trim().split("\n");
  const rows = lines.slice(1).map((l) => l.split(","));

  const live    = rows.filter((r) => r[11] === "LIVE");
  const paper   = rows.filter((r) => r[11] === "PAPER");
  const blocked = rows.filter((r) => r[11] === "BLOCKED");

  // Exit rows are SELL rows with P&L in notes
  const liveExits  = live.filter((r) => r[4] === "SELL" || r[4] === "BUY" && r[12]?.includes("P&L"));
  const totalVolume = live.reduce((sum, r) => sum + parseFloat(r[7] || 0), 0);
  const totalFees   = live.reduce((sum, r) => sum + parseFloat(r[8] || 0), 0);

  // Extract P&L from notes: "TP hit — P&L: +$12.34"
  let totalPnl = 0;
  for (const r of liveExits) {
    const match = (r[12] || "").match(/P&L: ([+-]?\$?[\d.]+)/);
    if (match) totalPnl += parseFloat(match[1].replace("$", ""));
  }

  const openPositions = loadPositions().filter((p) => !p.paperTrading);

  console.log("\n── Tax Summary ──────────────────────────────────────────\n");
  console.log(`  Total decisions logged : ${rows.length}`);
  console.log(`  Live trades executed   : ${live.filter((r) => r[4] === "BUY").length}`);
  console.log(`  Live trades closed     : ${liveExits.length}`);
  console.log(`  Open positions         : ${openPositions.length}`);
  console.log(`  Paper trades           : ${paper.length}`);
  console.log(`  Blocked by safety check: ${blocked.length}`);
  console.log(`  Total volume (USD)     : $${totalVolume.toFixed(2)}`);
  console.log(`  Total fees paid (est.) : $${totalFees.toFixed(4)}`);
  console.log(`  Realised P&L           : ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}`);
  console.log(`\n  Full record: ${CSV_FILE}`);
  console.log("─────────────────────────────────────────────────────────\n");
}

// ─── Email Notifications ─────────────────────────────────────────────────────

async function sendEmail(subject, body) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
  });
  try {
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: process.env.EMAIL_TO,
      subject,
      text: body,
    });
    console.log(`📧 Email sent → ${process.env.EMAIL_TO}`);
  } catch (err) {
    console.log(`⚠️  Email failed: ${err.message}`);
  }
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

  // Fetch candle data for reversal divergence strategy
  console.log("\n── Fetching market data from Bybit ─────────────────────\n");
  const candles = await fetchCandles(CONFIG.symbol, CONFIG.timeframe, 200);
  const price = candles[candles.length - 1].close;
  console.log(`  Current price: $${price.toFixed(2)}`);
  console.log(`  Candles loaded: ${candles.length} x ${CONFIG.timeframe}`);
  console.log(`  Latest candle: ${new Date(candles[candles.length - 1].time).toISOString()}`);

  // Check if any open positions have hit TP or SL
  await checkOpenPositions(price);

  // Run reversal divergence safety check
  const { results, allPass, side, entryPrice, stopLoss, tp1, tp2 } = runSafetyCheck(candles);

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
    timeframe: CONFIG.timeframe,
    side,
    price,
    indicators: { strategy: `Reversal-Divergence-RSI${RSI_PERIOD}-MACD${MACD_FAST}/${MACD_SLOW}/${MACD_SIGNAL}` },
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
    await sendEmail(
      `🚨 Trading Signal: ${side.toUpperCase()} ${CONFIG.symbol}`,
      `Trading Bot Signal\n\nSymbol : ${CONFIG.symbol}\nSide   : ${side.toUpperCase()}\nEntry  : $${entryPrice.toFixed(2)}\nSL     : $${stopLoss.toFixed(2)}\nTP     : $${takeProfit.toFixed(2)}\nSize   : $${tradeSize.toFixed(2)}\nTime   : ${new Date().toISOString()}\nMode   : ${CONFIG.paperTrading ? "PAPER" : "LIVE"}`
    );
    console.log(`✅ ALL CONDITIONS MET`);

    const orderSide = side === "long" ? "buy" : "sell";

    if (CONFIG.paperTrading) {
      console.log(
        `\n📋 PAPER TRADE — would ${orderSide} ${CONFIG.symbol} ~$${tradeSize.toFixed(2)} market @ $${entryPrice.toFixed(2)}`,
      );
      console.log(`   SL $${stopLoss.toFixed(2)} | TP1 $${tp1.toFixed(2)} | TP2 $${tp2.toFixed(2)}`);
      console.log(`   (Set PAPER_TRADING=false in .env to place real orders)`);
      logEntry.orderPlaced = true;
      logEntry.orderId = `PAPER-${Date.now()}`;
      const quantity = tradeSize / entryPrice;
      saveOpenPosition(CONFIG.symbol, side, entryPrice, stopLoss, tp1, tp2, quantity, logEntry.orderId, true);
    } else {
      console.log(
        `\n🔴 PLACING LIVE MARKET ORDER — $${tradeSize.toFixed(2)} ${orderSide.toUpperCase()} ${CONFIG.symbol} @ ~$${entryPrice.toFixed(2)}`,
      );
      console.log(`   SL $${stopLoss.toFixed(2)} | TP1 $${tp1.toFixed(2)} | TP2 $${tp2.toFixed(2)}`);
      try {
        const order = await placeBybitOrder(CONFIG.symbol, orderSide, tradeSize, entryPrice, "Market");
        logEntry.orderPlaced = true;
        logEntry.orderId = order.orderId;
        console.log(`✅ ORDER PLACED — ${order.orderId}`);
        const quantity = tradeSize / entryPrice;
        saveOpenPosition(CONFIG.symbol, side, entryPrice, stopLoss, tp1, tp2, quantity, order.orderId, false);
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
