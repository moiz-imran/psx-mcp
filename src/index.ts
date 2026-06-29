import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const PSX_BASE = "https://dps.psx.com.pk";

// ─── Types ────────────────────────────────────────────────────────────────────
interface StockRow {
  symbol: string;
  sectorCode: string;
  indices: string;
  ldcp: number;
  open: number;
  high: number;
  low: number;
  current: number;
  change: number;
  changePct: number;
  volume: number;
}

interface EodEntry {
  timestamp: number;
  close: number;
  volume: number;
  open: number;
}

interface CompanyProfile {
  name: string;
  sector: string;
  w52Low: number;
  w52High: number;
  marketCapKPkr: number;   // PKR thousands (000s)
  sharesOutstanding: number;
  freeFloatShares: number;
  freeFloatPct: number;
  peRatioTTM: number;
  salesKPkr: number;       // PKR thousands (most recent annual)
  patKPkr: number;         // PKR thousands (most recent annual)
  epsTTM: number;          // PKR per share (not in thousands)
  fiscalYearEnd: string;
  ceo: string;
  chairperson: string;
  auditor: string;
  recentAnnouncements: { date: string; title: string; link: string | null }[];
}

interface PayoutEntry {
  date: string;
  period: string;
  details: string;
  bookClosure: string;
}

interface ReportEntry {
  type: string;
  period: string;
  postingDate: string;
  link: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, "").trim();
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .trim();
}

function parseNum(s: string | undefined): number {
  if (!s) return 0;
  return parseFloat(s.replace(/,/g, "").replace(/\(([^)]+)\)/, "-$1")) || 0;
}

// ─── Data Fetchers ────────────────────────────────────────────────────────────
const MW_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
  "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
  "Referer": "https://dps.psx.com.pk/",
};

async function fetchMarketWatch(): Promise<StockRow[]> {
  const res = await fetch(`${PSX_BASE}/market-watch`, {
    headers: MW_HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  const html = await res.text();

  const tbodyMatch = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
  if (!tbodyMatch) throw new Error("Market data table not found");

  const rows: StockRow[] = [];
  for (const rowMatch of tbodyMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)]
      .map(m => m[1].replace(/<[^>]+>/g, "").trim());

    if (cells.length >= 11 && cells[0]) {
      const p = (s: string) => parseFloat(s.replace(/,/g, "")) || 0;
      rows.push({
        symbol: cells[0],
        sectorCode: cells[1],
        indices: cells[2],
        ldcp: p(cells[3]),
        open: p(cells[4]),
        high: p(cells[5]),
        low: p(cells[6]),
        current: p(cells[7]),
        change: p(cells[8]),
        changePct: p(cells[9].replace(/%/g, "")),
        volume: parseInt(cells[10].replace(/,/g, "")) || 0,
      });
    }
  }
  return rows;
}

async function fetchEod(symbol: string): Promise<EodEntry[]> {
  const res = await fetch(`${PSX_BASE}/timeseries/eod/${symbol}`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PSX-MCP/1.0)",
      "Accept": "application/json",
      "Referer": "https://dps.psx.com.pk/",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`PSX API error: ${res.status} ${res.statusText}`);

  const json = await res.json() as { status: number; data: number[][] };
  if (json.status !== 1 || !Array.isArray(json.data)) {
    throw new Error("Unexpected response from PSX timeseries API");
  }

  // Data is newest-first: [unix_ts, close, volume, open]
  return json.data.map(r => ({ timestamp: r[0], close: r[1], volume: r[2], open: r[3] }));
}

async function fetchCompanyProfile(symbol: string): Promise<CompanyProfile> {
  const res = await fetch(`${PSX_BASE}/company/${symbol}`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Accept": "text/html,*/*",
      "Referer": "https://dps.psx.com.pk/",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Company page error: ${res.status} for ${symbol}`);
  const html = await res.text();

  // Company name & sector
  const nameMatch = html.match(/class="quote__name">([^<]+)<\/div>/);
  const sectorMatch = html.match(/class="quote__sector">\s*<span>([^<]+)<\/span>/);

  // 52-week range (value is inside stats_value div)
  const w52Match = html.match(/52-WEEK RANGE \^<\/div><div class="stats_value">([\d.]+)\s*—\s*([\d.]+)/);

  // Equity stats (tight anchored regex to avoid picking up futures/CSF blocks)
  const mktCapMatch = html.match(/Market Cap.*?<div class="stats_value">([\d,.]+)</s);
  const sharesMatch = html.match(/<div class="stats_label">Shares<\/div><div class="stats_value">([\d,]+)</);
  const ffSharesMatch = html.match(/<div class="stats_label">Free Float<\/div><div class="stats_value">([\d,]+)</);
  const ffPctMatch = html.match(/<div class="stats_label">Free Float<\/div><div class="stats_value">([\d.]+)%</);
  const peMatch = html.match(/P\/E Ratio.*?<div class="stats_value">([\d.]+)</s);

  // Financials — find tbody containing Sales
  const tbodies = [...html.matchAll(/<tbody class="tbl__body">([\s\S]*?)<\/tbody>/g)].map(m => m[1]);
  const finTbody = tbodies.find(t => t.includes(">Sales<"));
  const fin: Record<string, string> = {};
  if (finTbody) {
    for (const m of finTbody.matchAll(/<tr><td>([^<]+)<\/td><td class="right"><span[^>]*>([\d,.()\-]+)<\/span>/g)) {
      const k = m[1].trim();
      if (!(k in fin)) fin[k] = m[2].trim();
    }
  }

  // Management — first tbody has CEO/Chairperson
  const mgmtTbody = tbodies[0] ?? "";
  const ceoMatch = mgmtTbody.match(/<strong>([^<]+)<\/strong><\/td><td>CEO<\/td>/);
  const chairMatch = mgmtTbody.match(/<strong>([^<]+)<\/strong><\/td><td>Chairperson<\/td>/);

  // Profile fields (item__head → p)
  const profile: Record<string, string> = {};
  for (const m of html.matchAll(/class="item__head">([^<]+)<\/div><p>([^<]+)<\/p>/g)) {
    const k = m[1].trim();
    if (!(k in profile)) profile[k] = unescapeHtml(m[2]);
  }

  // Recent announcements (embedded in company page tbodies[1..3])
  const announcements: CompanyProfile["recentAnnouncements"] = [];
  for (const tbody of tbodies.slice(1, 4)) {
    for (const m of tbody.matchAll(/<tr><td>([\w ,]+)<\/td><td>([\s\S]*?)<\/td><td>([\s\S]*?)<\/td><\/tr>/g)) {
      const date = m[1].trim();
      const title = unescapeHtml(stripHtml(m[2])).trim();
      const pdfMatch = m[3].match(/href="(\/download[^"]+)"/);
      const link = pdfMatch ? `${PSX_BASE}${pdfMatch[1]}` : null;
      if (title) announcements.push({ date, title, link });
    }
  }

  return {
    name: nameMatch ? unescapeHtml(nameMatch[1]) : symbol,
    sector: sectorMatch ? unescapeHtml(sectorMatch[1]).trim() : "",
    w52Low: w52Match ? parseFloat(w52Match[1]) : 0,
    w52High: w52Match ? parseFloat(w52Match[2]) : 0,
    marketCapKPkr: parseNum(mktCapMatch?.[1]),
    sharesOutstanding: mktCapMatch ? parseInt((sharesMatch?.[1] ?? "0").replace(/,/g, "")) : 0,
    freeFloatShares: parseInt((ffSharesMatch?.[1] ?? "0").replace(/,/g, "")),
    freeFloatPct: parseFloat(ffPctMatch?.[1] ?? "0"),
    peRatioTTM: parseFloat(peMatch?.[1] ?? "0"),
    salesKPkr: parseNum(fin["Sales"]),
    patKPkr: parseNum(fin["Profit after Taxation"]),
    epsTTM: parseNum(fin["EPS"]),
    fiscalYearEnd: profile["Fiscal Year End"] ?? "",
    ceo: ceoMatch ? unescapeHtml(ceoMatch[1]) : "",
    chairperson: chairMatch ? unescapeHtml(chairMatch[1]) : "",
    auditor: unescapeHtml(profile["AUDITOR"] ?? ""),
    recentAnnouncements: announcements.slice(0, 10),
  };
}

async function fetchCompanyPayouts(symbol: string): Promise<PayoutEntry[]> {
  const res = await fetch(`${PSX_BASE}/company/payouts`, {
    method: "POST",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "text/html,*/*",
      "Referer": `https://dps.psx.com.pk/company/${symbol}`,
      "X-Requested-With": "XMLHttpRequest",
    },
    body: `symbol=${encodeURIComponent(symbol)}`,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Payouts error: ${res.status}`);
  const html = await res.text();

  const entries: PayoutEntry[] = [];
  const tbody = html.match(/<tbody class="tbl__body">([\s\S]*?)<\/tbody>/);
  if (tbody) {
    for (const m of tbody[1].matchAll(/<tr><td>([^<]+)<\/td><td>([^<]+)<\/td><td>([^<]+)<\/td><td>([^<]+)<\/td><\/tr>/g)) {
      entries.push({
        date: m[1].trim(),
        period: m[2].trim(),
        details: m[3].trim(),
        bookClosure: m[4].trim(),
      });
    }
  }
  return entries;
}

async function fetchCompanyReports(symbol: string): Promise<ReportEntry[]> {
  const res = await fetch(`${PSX_BASE}/company/reports/${symbol}`, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      "Accept": "text/html,*/*",
      "Referer": `https://dps.psx.com.pk/company/${symbol}`,
      "X-Requested-With": "XMLHttpRequest",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Reports error: ${res.status}`);
  const html = await res.text();

  const entries: ReportEntry[] = [];
  for (const m of html.matchAll(/<tr><td><a[^>]+href="([^"]+)"[^>]*>([^<]+)<\/a><\/td><td>([^<]+)<\/td><td>([^<]+)<\/td><\/tr>/g)) {
    entries.push({
      link: m[1],
      type: m[2].trim(),
      period: m[3].trim(),
      postingDate: m[4].trim(),
    });
  }
  // Sort by postingDate descending
  return entries.sort((a, b) => b.postingDate.localeCompare(a.postingDate));
}

// ─── Formatters ───────────────────────────────────────────────────────────────
function fmtNum(n: number | null | undefined, d = 2): string {
  if (n == null || isNaN(n)) return "N/A";
  return n.toLocaleString("en-PK", { minimumFractionDigits: d, maximumFractionDigits: d });
}

function fmtChange(change: number, pct: number): string {
  const arrow = change >= 0 ? "▲" : "▼";
  const sign = change >= 0 ? "+" : "";
  return `${arrow} ${sign}${fmtNum(change)} (${sign}${fmtNum(pct)}%)`;
}

function tsToDate(unix: number): string {
  return new Date(unix * 1000).toISOString().slice(0, 10);
}

function fmtBn(kPkr: number): string {
  const bn = kPkr / 1_000_000;
  if (bn >= 1000) return `PKR ${fmtNum(bn / 1000, 1)}tn`;
  return `PKR ${fmtNum(bn, 1)}bn`;
}

// ─── Env ──────────────────────────────────────────────────────────────────────
export interface Env {
  MCP_OBJECT: DurableObjectNamespace;
}

// ─── MCP Agent ────────────────────────────────────────────────────────────────
export class PSXMcp extends McpAgent<Env, unknown, Record<string, unknown>> {
  server = new McpServer({ name: "psx-connector", version: "1.1.0" });

  async init() {
    // ── Tool 1: Market Summary ───────────────────────────────────────────────
    this.server.tool(
      "psx_market_summary",
      "Get PSX market summary — top gainers, losers, most active stocks, and market breadth.",
      {},
      async () => {
        try {
          const rows = await fetchMarketWatch();
          const kse100 = rows.filter(r => r.indices.includes("KSE100"));

          const advances = rows.filter(r => r.change > 0).length;
          const declines = rows.filter(r => r.change < 0).length;
          const unchanged = rows.filter(r => r.change === 0).length;

          const gainers = [...kse100].sort((a, b) => b.changePct - a.changePct).slice(0, 5);
          const losers = [...kse100].sort((a, b) => a.changePct - b.changePct).slice(0, 5);
          const active = [...rows].sort((a, b) => b.volume - a.volume).slice(0, 5);

          const lines = [
            "📊 PSX MARKET SUMMARY",
            "═══════════════════════════════════════",
            `Updated: ${new Date().toLocaleString("en-PK", { timeZone: "Asia/Karachi" })} PKT`,
            "",
            `Market Breadth (All Stocks): ▲${advances}  ▼${declines}  =${unchanged}  Total ${rows.length}`,
            "",
            "🔼 KSE-100 TOP GAINERS",
            `${"Symbol".padEnd(10)} ${"Price".padStart(10)} ${"Change%".padStart(10)}`,
            "─".repeat(34),
          ];
          for (const s of gainers) {
            lines.push(`${s.symbol.padEnd(10)} ${"PKR " + fmtNum(s.current)} ${("+" + fmtNum(s.changePct) + "%").padStart(10)}`);
          }

          lines.push("", "🔽 KSE-100 TOP LOSERS", `${"Symbol".padEnd(10)} ${"Price".padStart(10)} ${"Change%".padStart(10)}`, "─".repeat(34));
          for (const s of losers) {
            lines.push(`${s.symbol.padEnd(10)} ${"PKR " + fmtNum(s.current)} ${(fmtNum(s.changePct) + "%").padStart(10)}`);
          }

          lines.push("", "📈 MOST ACTIVE (by volume)", `${"Symbol".padEnd(10)} ${"Price".padStart(10)} ${"Volume".padStart(16)}`, "─".repeat(40));
          for (const s of active) {
            lines.push(`${s.symbol.padEnd(10)} ${"PKR " + fmtNum(s.current)} ${s.volume.toLocaleString().padStart(16)}`);
          }

          lines.push("", "Source: PSX Data Portal (dps.psx.com.pk)");
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Failed: ${(err as Error).message}` }], isError: true };
        }
      }
    );

    // ── Tool 2: Stock Quote ──────────────────────────────────────────────────
    this.server.tool(
      "psx_stock_quote",
      "Get the latest stock quote for a PSX-listed company, including 52-week high/low. Provide the ticker symbol e.g. OGDC, HBL, LUCK.",
      { symbol: z.string().min(1).max(10).describe("PSX ticker symbol e.g. OGDC, HBL, LUCK") },
      async ({ symbol }) => {
        const sym = symbol.toUpperCase().trim();
        try {
          const [eod, mwRows] = await Promise.all([
            fetchEod(sym),
            fetchMarketWatch(),
          ]);

          if (eod.length === 0) {
            return { content: [{ type: "text" as const, text: `❌ No data for "${sym}". Check the ticker.` }], isError: true };
          }

          const today = mwRows.find(r => r.symbol === sym);
          const latest = eod[0];
          const prev = eod.length > 1 ? eod[1] : null;
          const change = prev ? latest.close - prev.close : 0;
          const changePct = prev && prev.close > 0 ? (change / prev.close) * 100 : 0;

          // 52-week high/low from close prices (up to 252 trading days)
          const w52Data = eod.slice(0, Math.min(252, eod.length));
          const w52High = Math.max(...w52Data.map(d => d.close));
          const w52Low = Math.min(...w52Data.map(d => d.close));
          const pctFromHigh = w52High > 0 ? ((latest.close - w52High) / w52High) * 100 : 0;
          const pctFromLow = w52Low > 0 ? ((latest.close - w52Low) / w52Low) * 100 : 0;

          const lines = [
            `📈 ${sym} — PSX Stock Quote`,
            "═══════════════════════════════════════",
            `Date    : ${tsToDate(latest.timestamp)}`,
            "",
            `Open    : PKR ${fmtNum(today?.open ?? latest.open)}`,
            `High    : PKR ${fmtNum(today?.high ?? latest.close)}`,
            `Low     : PKR ${fmtNum(today?.low ?? latest.close)}`,
            `Close   : PKR ${fmtNum(today?.current ?? latest.close)}`,
            `Volume  : ${(today?.volume ?? latest.volume).toLocaleString()}`,
          ];
          if (prev) lines.push(`Change  : ${fmtChange(change, changePct)}`);
          if (prev) lines.push(`Prev    : PKR ${fmtNum(prev.close)}`);

          lines.push(
            "",
            "52-WEEK RANGE",
            `  High  : PKR ${fmtNum(w52High)}  (${fmtNum(pctFromHigh)}% from high)`,
            `  Low   : PKR ${fmtNum(w52Low)}  (+${fmtNum(pctFromLow)}% from low)`,
            `  Days  : ${w52Data.length} trading days`,
          );

          lines.push("", "Source: PSX Data Portal (dps.psx.com.pk)");
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Failed for ${sym}: ${(err as Error).message}` }], isError: true };
        }
      }
    );

    // ── Tool 3: Stock History ────────────────────────────────────────────────
    this.server.tool(
      "psx_stock_history",
      "Get historical end-of-day price data for a PSX-listed stock.",
      {
        symbol: z.string().min(1).max(10).describe("PSX ticker symbol"),
        days: z.number().int().min(1).max(365).optional().default(30).describe("Trading days to return (default 30)"),
      },
      async ({ symbol, days }) => {
        const sym = symbol.toUpperCase().trim();
        try {
          const data = await fetchEod(sym);
          if (data.length === 0) {
            return { content: [{ type: "text" as const, text: `❌ No historical data for "${sym}".` }], isError: true };
          }

          const slice = data.slice(0, days).reverse(); // oldest → newest for display

          const lines = [
            `📊 ${sym} — Historical EOD (last ${slice.length} trading days)`,
            "═══════════════════════════════════════",
            `${"Date".padEnd(12)} ${"Open".padStart(10)} ${"Close".padStart(10)} ${"Volume".padStart(14)}`,
            "─".repeat(50),
          ];

          for (const row of slice) {
            lines.push(`${tsToDate(row.timestamp).padEnd(12)} ${fmtNum(row.open).padStart(10)} ${fmtNum(row.close).padStart(10)} ${row.volume.toLocaleString().padStart(14)}`);
          }

          lines.push("", `Showing ${slice.length} of ${data.length} available records.`, "Source: PSX Data Portal (dps.psx.com.pk)");
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Failed for ${sym}: ${(err as Error).message}` }], isError: true };
        }
      }
    );

    // ── Tool 4: Search Stocks ────────────────────────────────────────────────
    this.server.tool(
      "psx_search_stocks",
      "Search for companies listed on the Pakistan Stock Exchange by partial ticker symbol.",
      { query: z.string().min(1).describe("Partial ticker symbol e.g. 'HBL', 'OG', 'LUCK', 'cement'") },
      async ({ query }) => {
        try {
          const rows = await fetchMarketWatch();
          const q = query.toUpperCase().trim();
          const results = rows.filter(r => r.symbol.includes(q));

          if (results.length === 0) {
            return { content: [{ type: "text" as const, text: `🔍 No results for "${query}".` }] };
          }

          const lines = [
            `🔍 PSX Search: "${query}"`,
            "═══════════════════════════════════════",
            `${"Symbol".padEnd(12)} ${"LDCP".padStart(10)} ${"Current".padStart(10)} ${"Change%".padStart(10)}`,
            "─".repeat(46),
          ];
          for (const s of results.slice(0, 25)) {
            lines.push(`${s.symbol.padEnd(12)} ${fmtNum(s.ldcp).padStart(10)} ${fmtNum(s.current).padStart(10)} ${(fmtNum(s.changePct) + "%").padStart(10)}`);
          }
          lines.push("", results.length > 25 ? `Showing 25 of ${results.length}` : `${results.length} result(s) found.`);
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Search failed: ${(err as Error).message}` }], isError: true };
        }
      }
    );

    // ── Tool 5: Sector Summary ───────────────────────────────────────────────
    this.server.tool(
      "psx_sector_summary",
      "Get a sector-wise breakdown of PSX market performance — advances, declines, and volume by sector.",
      {},
      async () => {
        try {
          const rows = await fetchMarketWatch();

          const sectors = new Map<string, { advances: number; declines: number; unchanged: number; volume: number; stocks: number }>();
          for (const r of rows) {
            if (!sectors.has(r.sectorCode)) sectors.set(r.sectorCode, { advances: 0, declines: 0, unchanged: 0, volume: 0, stocks: 0 });
            const s = sectors.get(r.sectorCode)!;
            s.stocks++;
            s.volume += r.volume;
            if (r.change > 0) s.advances++;
            else if (r.change < 0) s.declines++;
            else s.unchanged++;
          }

          const sorted = [...sectors.entries()].sort((a, b) => b[1].volume - a[1].volume);

          const lines = [
            "🏭 PSX SECTOR SUMMARY",
            "═══════════════════════════════════════",
            `Updated: ${new Date().toLocaleString("en-PK", { timeZone: "Asia/Karachi" })} PKT`,
            "",
            `${"Sector".padEnd(10)} ${"Stks".padStart(6)} ${"▲".padStart(5)} ${"▼".padStart(5)} ${"Volume".padStart(16)}`,
            "─".repeat(46),
          ];
          for (const [code, s] of sorted) {
            lines.push(`${code.padEnd(10)} ${String(s.stocks).padStart(6)} ${String(s.advances).padStart(5)} ${String(s.declines).padStart(5)} ${s.volume.toLocaleString().padStart(16)}`);
          }
          lines.push("", "Source: PSX Data Portal (dps.psx.com.pk)");
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Failed: ${(err as Error).message}` }], isError: true };
        }
      }
    );

    // ── Tool 6: Company Profile ──────────────────────────────────────────────
    this.server.tool(
      "psx_company_profile",
      "Get detailed company profile for a PSX-listed company: market cap, shares outstanding, free float, P/E ratio, EPS, annual financials (sales/PAT), 52-week range, management, auditor, fiscal year end, and recent announcements.",
      { symbol: z.string().min(1).max(10).describe("PSX ticker symbol e.g. OGDC, HBL, LUCK") },
      async ({ symbol }) => {
        const sym = symbol.toUpperCase().trim();
        try {
          const p = await fetchCompanyProfile(sym);

          const mktCapBn = p.marketCapKPkr / 1_000_000;
          const salesBn = p.salesKPkr / 1_000_000;
          const patBn = p.patKPkr / 1_000_000;
          const patMargin = p.salesKPkr > 0 ? (p.patKPkr / p.salesKPkr) * 100 : 0;

          const lines = [
            `🏢 ${sym} — Company Profile`,
            "═══════════════════════════════════════",
            `Name    : ${p.name}`,
            `Sector  : ${p.sector}`,
            `FY End  : ${p.fiscalYearEnd}`,
            "",
            "EQUITY",
            `Market Cap     : ${fmtBn(p.marketCapKPkr)}`,
            `Shares Out.    : ${p.sharesOutstanding.toLocaleString()}`,
            `Free Float     : ${p.freeFloatShares.toLocaleString()} (${fmtNum(p.freeFloatPct, 1)}%)`,
            "",
            "VALUATION",
            `P/E (TTM)      : ${p.peRatioTTM > 0 ? fmtNum(p.peRatioTTM) + "x" : "N/A"}`,
            `EPS (TTM)      : PKR ${fmtNum(p.epsTTM)}`,
            "",
            "52-WEEK RANGE",
            `  High : PKR ${fmtNum(p.w52High)}`,
            `  Low  : PKR ${fmtNum(p.w52Low)}`,
          ];

          if (p.salesKPkr > 0 || p.patKPkr > 0) {
            lines.push(
              "",
              "ANNUAL FINANCIALS (most recent year, PKR 000s)",
              `Sales          : PKR ${p.salesKPkr.toLocaleString()} (${fmtNum(salesBn, 1)}bn)`,
              `PAT            : PKR ${p.patKPkr.toLocaleString()} (${fmtNum(patBn, 1)}bn)`,
              `Net Margin     : ${fmtNum(patMargin, 1)}%`,
            );
          }

          lines.push(
            "",
            "MANAGEMENT & GOVERNANCE",
          );
          if (p.ceo) lines.push(`CEO            : ${p.ceo}`);
          if (p.chairperson) lines.push(`Chairperson    : ${p.chairperson}`);
          if (p.auditor) lines.push(`Auditor        : ${p.auditor}`);

          if (p.recentAnnouncements.length > 0) {
            lines.push("", "RECENT ANNOUNCEMENTS");
            for (const a of p.recentAnnouncements.slice(0, 6)) {
              const link = a.link ? ` → ${a.link}` : "";
              lines.push(`  ${a.date.padEnd(15)} ${a.title.slice(0, 55)}${link}`);
            }
          }

          lines.push("", "Source: PSX Data Portal (dps.psx.com.pk) · Data: Capital Stake");
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Failed for ${sym}: ${(err as Error).message}` }], isError: true };
        }
      }
    );

    // ── Tool 7: Company Payouts (Dividend History) ───────────────────────────
    this.server.tool(
      "psx_company_payouts",
      "Get dividend and bonus share payout history for a PSX-listed company. Shows payout percentage of face value, period, and book closure dates.",
      { symbol: z.string().min(1).max(10).describe("PSX ticker symbol e.g. OGDC, HBL, LUCK") },
      async ({ symbol }) => {
        const sym = symbol.toUpperCase().trim();
        try {
          const payouts = await fetchCompanyPayouts(sym);

          if (payouts.length === 0) {
            return { content: [{ type: "text" as const, text: `ℹ️ No payout history found for "${sym}".` }] };
          }

          const lines = [
            `💰 ${sym} — Payout History`,
            "═══════════════════════════════════════",
            `${"Date".padEnd(28)} ${"Period".padEnd(18)} ${"Payout".padEnd(20)} ${"Book Closure"}`,
            "─".repeat(90),
          ];

          for (const p of payouts) {
            lines.push(`${p.date.padEnd(28)} ${p.period.padEnd(18)} ${p.details.padEnd(20)} ${p.bookClosure}`);
          }

          lines.push(
            "",
            "Note: Payout % is of face value (typically PKR 10/share). (D)=Cash Dividend, (B)=Bonus Shares.",
            "Source: PSX Data Portal (dps.psx.com.pk)",
          );
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Failed for ${sym}: ${(err as Error).message}` }], isError: true };
        }
      }
    );

    // ── Tool 8: Company Financial Reports ───────────────────────────────────
    this.server.tool(
      "psx_company_reports",
      "List financial reports (annual and quarterly) filed by a PSX-listed company, with direct PDF download links to PSX Financials portal.",
      {
        symbol: z.string().min(1).max(10).describe("PSX ticker symbol e.g. OGDC, HBL, LUCK"),
        limit: z.number().int().min(1).max(50).optional().default(20).describe("Maximum reports to return (default 20, max 50)"),
      },
      async ({ symbol, limit }) => {
        const sym = symbol.toUpperCase().trim();
        try {
          const reports = await fetchCompanyReports(sym);

          if (reports.length === 0) {
            return { content: [{ type: "text" as const, text: `ℹ️ No financial reports found for "${sym}".` }] };
          }

          const slice = reports.slice(0, limit);

          const lines = [
            `📄 ${sym} — Financial Reports`,
            "═══════════════════════════════════════",
            `${"Type".padEnd(12)} ${"Period".padEnd(14)} ${"Filed".padEnd(12)} Link`,
            "─".repeat(80),
          ];

          for (const r of slice) {
            lines.push(`${r.type.padEnd(12)} ${r.period.padEnd(14)} ${r.postingDate.padEnd(12)} ${r.link}`);
          }

          lines.push(
            "",
            `Showing ${slice.length} of ${reports.length} reports (most recent first).`,
            "Source: PSX Financials (financials.psx.com.pk)",
          );
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `❌ Failed for ${sym}: ${(err as Error).message}` }], isError: true };
        }
      }
    );
  }
}

// ─── Logo & Landing Page ──────────────────────────────────────────────────────
const LOGO_SVG = `<?xml version="1.0" encoding="utf-8"?>
<svg version="1.1" id="layer" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="0px" y="0px"
	 viewBox="352 0 336.4 300" style="enable-background:new 352 0 336.4 300;" xml:space="preserve">
<style type="text/css">
	.st0{fill:#10A453;}
	.st1{fill:#02723B;}
	.st2{fill:#11A355;}
	.st3{fill:#57BD55;}
	.st4{fill:#D0A74F;}
</style>
<g>
	<polygon class="st0" points="515.6,0 481.8,13 481.8,133.4 515.6,123.7 "/>
	<polygon class="st1" points="473.9,57 440.2,71.9 440.3,147.1 473.9,133.3 "/>
	<polygon class="st1" points="431.9,86.3 398.1,101.2 398.1,164.9 431.9,150.6 "/>
	<polygon class="st2" points="523.8,0 557.5,13 557.5,133.4 523.8,123.7 "/>
	<polygon class="st3" points="565.4,57 599.2,71.9 599,147.1 565.4,133.3 "/>
	<polygon class="st3" points="607.5,86.3 641.3,101.2 641.3,164.9 607.5,150.6 "/>
	<path class="st4" d="M661.6,46.7c13.9,23.8,21.9,51.2,21.9,80.6c0,89-73.1,161-163.3,161s-163.3-72.1-163.3-161
		c0-29.3,8-57,21.9-80.6c-17,25.6-26.8,56.3-26.8,89c0,90.7,75.3,164.3,168.2,164.3s168.2-73.6,168.2-164.3
		C688.4,102.8,678.6,72.3,661.6,46.7"/>
	<path class="st1" d="M420.3,237.9v-75.4l35.5-14.2c16.5-6.6,25.5,0.9,25.5,14.2c0,13.2-9.2,27.9-25.5,34.4l-19.3,7.7v26.9
		L420.3,237.9z M464.8,169c0-6.3-4.9-8.3-11.3-5.7l-17,6.9v20.3l17-6.9C459.9,181.1,464.8,175.2,464.8,169"/>
	<path class="st2" d="M486.4,201l8.9-12.6c5.3,5.6,13.6,10.3,24,10.3c9,0,13.2-4,13.2-8.3c0-13.2-43.7-4-43.7-32.3
		c0-12.6,10.9-23,28.8-23c12,0,22,3.6,29.6,10.6l-9,12c-6.2-5.7-14.3-8.3-22-8.3c-6.9,0-10.7,3-10.7,7.4c0,11.9,43.5,3.9,43.5,32.1
		c0,13.7-10,24.2-30.3,24.2C504,213,493.6,208.1,486.4,201"/>
	<polygon class="st3" points="610.3,229.7 591.5,196.7 572.3,215.4 553.1,208.1 580.6,182.2 554.8,138 574,145.3 591.5,176
		608.6,158.3 628.1,165.6 602.2,190.2 629.8,237 "/>
</g>
</svg>`;

const LANDING_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>PSX MCP Server</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8faf9; margin: 0; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { background: white; border-radius: 16px; padding: 48px; text-align: center; box-shadow: 0 4px 24px rgba(0,0,0,0.08); max-width: 520px; width: 90%; }
    .logo { width: 120px; height: auto; margin-bottom: 24px; }
    h1 { color: #02723B; font-size: 1.5rem; margin: 0 0 8px; }
    p { color: #666; margin: 0 0 24px; font-size: 0.95rem; }
    .badge { display: inline-block; background: #e6f4ec; color: #02723B; border-radius: 20px; padding: 4px 14px; font-size: 0.8rem; font-weight: 600; margin-bottom: 24px; }
    .endpoint { background: #f4f4f4; border-radius: 8px; padding: 12px 16px; font-family: monospace; font-size: 0.85rem; color: #333; word-break: break-all; }
    .tools { text-align: left; margin-top: 24px; }
    .tools h2 { font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.05em; color: #999; margin: 0 0 12px; }
    .tool { padding: 6px 0; font-size: 0.88rem; color: #444; border-bottom: 1px solid #f0f0f0; }
    .tool:last-child { border-bottom: none; }
    .tool code { background: #f0f7f3; color: #02723B; padding: 2px 6px; border-radius: 4px; font-size: 0.82rem; }
  </style>
</head>
<body>
  <div class="card">
    ${LOGO_SVG.replace('<?xml version="1.0" encoding="utf-8"?>', '').trim().replace('<svg ', '<svg class="logo" ')}
    <h1>PSX MCP Server</h1>
    <p>Pakistan Stock Exchange data for Claude</p>
    <div class="badge">● Live</div>
    <div class="endpoint">/mcp</div>
    <div class="tools">
      <h2>Available Tools</h2>
      <div class="tool"><code>psx_market_summary</code> — Top gainers, losers &amp; market breadth</div>
      <div class="tool"><code>psx_stock_quote</code> — Latest quote + 52-week range</div>
      <div class="tool"><code>psx_stock_history</code> — Historical EOD price data</div>
      <div class="tool"><code>psx_search_stocks</code> — Search listed companies</div>
      <div class="tool"><code>psx_sector_summary</code> — Sector-wise performance</div>
      <div class="tool"><code>psx_company_profile</code> — Market cap, P/E, EPS, management &amp; filings</div>
      <div class="tool"><code>psx_company_payouts</code> — Dividend &amp; bonus share history</div>
      <div class="tool"><code>psx_company_reports</code> — Financial report PDFs with direct links</div>
    </div>
  </div>
</body>
</html>`;

// ─── Worker Entry Point ───────────────────────────────────────────────────────
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response(LANDING_HTML, { headers: { "Content-Type": "text/html;charset=UTF-8" } });
    }

    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ status: "ok", name: "PSX MCP Server", version: "1.1.0" }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/logo.svg") {
      return new Response(LOGO_SVG, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
    }

    if (url.pathname === "/mcp") {
      return PSXMcp.serve("/mcp").fetch(request, env, ctx);
    }

    if (url.pathname === "/sse" || url.pathname === "/sse/message") {
      return PSXMcp.serveSSE("/sse").fetch(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
};
