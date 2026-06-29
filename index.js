#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const PSX_BASE = "https://dps.psx.com.pk";

async function psxFetch(path) {
  const res = await fetch(`${PSX_BASE}${path}`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PSX-MCP/1.0)",
      Accept: "application/json, text/plain, */*",
      Referer: "https://dps.psx.com.pk/",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`PSX API error: ${res.status} ${res.statusText}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`PSX returned non-JSON from ${path}`);
  }
}

function fmtNum(n, decimals = 2) {
  const num = Number(n);
  if (n == null || isNaN(num)) return "N/A";
  return num.toLocaleString("en-PK", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function fmtChange(change, pct) {
  const arrow = change >= 0 ? "▲" : "▼";
  const sign = change >= 0 ? "+" : "";
  return `${arrow} ${sign}${fmtNum(change)} (${sign}${fmtNum(pct)}%)`;
}

const server = new McpServer({ name: "psx-connector", version: "1.0.0" });

server.tool(
  "psx_market_summary",
  "Get the current PSX market summary — KSE-100, KSE-30, KMI-30 and all major indices with current values and daily changes.",
  {},
  async () => {
    try {
      const data = await psxFetch("/indices");
      if (!Array.isArray(data)) throw new Error("Unexpected response format");

      const lines = [
        "📊 PSX MARKET SUMMARY",
        "═══════════════════════════════════════",
        `Updated: ${new Date().toLocaleString("en-PK", { timeZone: "Asia/Karachi" })} PKT`,
        "",
      ];

      for (const idx of data) {
        const name = idx.index_name || idx.name || idx.INDEXNAME || "Unknown";
        const current = Number(idx.current || idx.CURRENT || idx.close || 0);
        const change = Number(idx.change || idx.CHANGE || 0);
        const changePct = Number(idx.change_p || idx.CHANGE_P || idx.changePct || 0);
        lines.push(name, `  Current : ${fmtNum(current)}`, `  Change  : ${fmtChange(change, changePct)}`, "");
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text", text: `❌ Failed to fetch market summary: ${err.message}` }], isError: true };
    }
  }
);

server.tool(
  "psx_stock_quote",
  "Get the latest end-of-day stock quote for a PSX-listed company. Provide the ticker symbol e.g. OGDC, HBL, LUCK, PSO, ENGRO.",
  { symbol: z.string().min(1).max(10).describe("PSX ticker symbol e.g. OGDC, HBL, LUCK") },
  async ({ symbol }) => {
    const sym = symbol.toUpperCase().trim();
    try {
      const data = await psxFetch(`/timeseries/eod/${sym}`);
      if (!Array.isArray(data) || data.length === 0) {
        return { content: [{ type: "text", text: `❌ No data found for "${sym}".` }], isError: true };
      }

      const latest = data[data.length - 1];
      const prev = data.length > 1 ? data[data.length - 2] : null;
      const close = Number(latest.c ?? latest.close);
      const prevClose = prev ? Number(prev.c ?? prev.close) : null;
      const change = prevClose != null ? close - prevClose : null;
      const changePct = prevClose != null && change != null ? (change / prevClose) * 100 : null;

      const lines = [
        `📈 ${sym} — PSX Stock Quote`,
        "═══════════════════════════════════════",
        `Date    : ${latest.t ?? latest.date ?? "N/A"}`,
        "",
        `Open    : PKR ${fmtNum(latest.o ?? latest.open)}`,
        `High    : PKR ${fmtNum(latest.h ?? latest.high)}`,
        `Low     : PKR ${fmtNum(latest.l ?? latest.low)}`,
        `Close   : PKR ${fmtNum(close)}`,
        `Volume  : ${Number(latest.v ?? latest.volume ?? 0).toLocaleString()}`,
      ];
      if (change !== null) lines.push(`Change  : ${fmtChange(change, changePct)}`);
      lines.push("", "Source: PSX Data Portal (dps.psx.com.pk) — end-of-day data");

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text", text: `❌ Failed to fetch quote for ${sym}: ${err.message}` }], isError: true };
    }
  }
);

server.tool(
  "psx_stock_history",
  "Get historical end-of-day (OHLCV) price data for a PSX-listed stock.",
  {
    symbol: z.string().min(1).max(10).describe("PSX ticker symbol e.g. OGDC, HBL"),
    days: z.number().int().min(1).max(365).optional().default(30).describe("Trading days to return (default 30, max 365)"),
  },
  async ({ symbol, days }) => {
    const sym = symbol.toUpperCase().trim();
    try {
      const data = await psxFetch(`/timeseries/eod/${sym}`);
      if (!Array.isArray(data) || data.length === 0) {
        return { content: [{ type: "text", text: `❌ No historical data found for "${sym}".` }], isError: true };
      }

      const slice = data.slice(-days);
      const lines = [
        `📊 ${sym} — Historical EOD Data (last ${slice.length} trading days)`,
        "═══════════════════════════════════════",
        `${"Date".padEnd(12)} ${"Open".padStart(10)} ${"High".padStart(10)} ${"Low".padStart(10)} ${"Close".padStart(10)} ${"Volume".padStart(12)}`,
        "─".repeat(68),
      ];

      for (const row of slice) {
        lines.push(
          `${String(row.t ?? row.date ?? "").padEnd(12)} ${fmtNum(row.o ?? row.open).padStart(10)} ${fmtNum(row.h ?? row.high).padStart(10)} ${fmtNum(row.l ?? row.low).padStart(10)} ${fmtNum(row.c ?? row.close).padStart(10)} ${Number(row.v ?? row.volume ?? 0).toLocaleString().padStart(12)}`
        );
      }

      lines.push("", `Total: ${data.length} records | Showing: ${slice.length}`, "Source: PSX Data Portal (dps.psx.com.pk)");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text", text: `❌ Failed to fetch history for ${sym}: ${err.message}` }], isError: true };
    }
  }
);

server.tool(
  "psx_search_stocks",
  "Search for companies listed on the Pakistan Stock Exchange by name or partial ticker symbol.",
  { query: z.string().min(1).describe("Company name or partial ticker e.g. 'Engro', 'HBL', 'cement'") },
  async ({ query }) => {
    try {
      const data = await psxFetch(`/securities?query=${encodeURIComponent(query)}`);
      if (!Array.isArray(data) || data.length === 0) {
        return { content: [{ type: "text", text: `🔍 No results for "${query}".` }] };
      }

      const lines = [
        `🔍 PSX Search: "${query}"`,
        "═══════════════════════════════════════",
        `${"Symbol".padEnd(12)} ${"Company Name".padEnd(40)} Sector`,
        "─".repeat(75),
      ];

      for (const s of data.slice(0, 25)) {
        const sym = String(s.symbol ?? s.SYMBOL ?? "").padEnd(12);
        const name = String(s.name ?? s.NAME ?? s.company_name ?? "").slice(0, 38).padEnd(40);
        const sector = String(s.sector ?? s.SECTOR ?? s.industry ?? "—");
        lines.push(`${sym} ${name} ${sector}`);
      }

      lines.push("", data.length > 25 ? `Showing 25 of ${data.length} results.` : `${data.length} result(s) found.`);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text", text: `❌ Search failed: ${err.message}` }], isError: true };
    }
  }
);

server.tool(
  "psx_sector_summary",
  "Get a sector-wise breakdown of PSX market performance — change % and volume by industry sector.",
  {},
  async () => {
    try {
      const data = await psxFetch("/sector-summary");
      if (!Array.isArray(data) || data.length === 0) throw new Error("Empty response from sector summary endpoint");

      const lines = [
        "🏭 PSX SECTOR SUMMARY",
        "═══════════════════════════════════════",
        `Updated: ${new Date().toLocaleString("en-PK", { timeZone: "Asia/Karachi" })} PKT`,
        "",
        `${"Sector".padEnd(38)} ${"Change%".padStart(8)} ${"Volume".padStart(14)}`,
        "─".repeat(65),
      ];

      for (const row of data) {
        const sector = String(row.sector ?? row.SECTOR ?? row.name ?? "Unknown").slice(0, 36).padEnd(38);
        const changePct = Number(row.change_p ?? row.changePct ?? row.CHANGE_P ?? 0);
        const volume = Number(row.volume ?? row.VOLUME ?? 0);
        lines.push(`${sector} ${`${changePct >= 0 ? "+" : ""}${fmtNum(changePct)}%`.padStart(8)} ${volume.toLocaleString().padStart(14)}`);
      }

      lines.push("", "Source: PSX Data Portal (dps.psx.com.pk)");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text", text: `❌ Failed to fetch sector summary: ${err.message}` }], isError: true };
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
