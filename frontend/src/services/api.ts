/** REST client for the FastAPI backend. Errors carry the HTTP status and the server's `detail` message. */
import type { MlInput } from "../ml/analyze";
import type { SignalInput } from "../ml/signal/features";
import type {
  Asset, BarsPayload, Clock, DcaResult, Health, DropMeasure, InvestMode, OptGoal, RebalanceMode, OptimizeResult, Quote,
} from "../types/api";

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

type Params = Record<string, string | number | boolean | undefined | null>;

async function get<T>(path: string, params?: Params, signal?: AbortSignal): Promise<T> {
  const qs = params
    ? "?" + new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)]),
    ).toString()
    : "";
  let resp: Response;
  try {
    resp = await fetch(path + qs, { signal, headers: { Accept: "application/json" } });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError("Cannot reach the local server. Is the backend running?", 0);
  }
  let body: unknown = null;
  try {
    body = await resp.json();
  } catch {
    /* non-JSON body */
  }
  if (!resp.ok) {
    const detail = (body as { detail?: string } | null)?.detail;
    throw new ApiError(detail || `Request failed (${resp.status})`, resp.status);
  }
  return body as T;
}

export interface BarsQuery {
  range: string;
  timeframe: string;
  extended?: boolean;
  start?: string;
  end?: string;
  load_from?: string;
  sma?: string;
  ema?: string;
  bb?: string;
  rsi?: string;
  macd?: string;
}

export const api = {
  health: () => get<Health>("/api/health"),
  clock: () => get<Clock>("/api/clock"),
  search: (q: string, signal?: AbortSignal) => get<Asset[]>("/api/search", { q }, signal),
  quote: (symbol: string) => get<Quote>(`/api/quote/${encodeURIComponent(symbol)}`),
  bars: (symbol: string, query: BarsQuery, signal?: AbortSignal) =>
    get<BarsPayload>(`/api/bars/${encodeURIComponent(symbol)}`, { ...query }, signal),
  /** Portfolio Strategy: weekly DCA of a mix ("AAPL:60,MSFT:40") vs 100% SPY and 100% QQQ. */
  portfolioDca: (q: { holdings: string; years: number; mode: InvestMode; amount?: number; weekday?: string; lump?: number;
    rebalance?: RebalanceMode; band?: number },
    signal?: AbortSignal) =>
    get<DcaResult>("/api/portfolio/dca", { ...q }, signal),
  /** The best weights of 2-10 stocks for a goal under weekly DCA, with a 70/30 holdout check (~1-10 s). */
  portfolioOptimize: (q: { symbols: string; amount: number; years: number; weekday: string; goal: OptGoal; mode: InvestMode;
    max_dd?: number; measure?: DropMeasure; rebalance?: RebalanceMode; band?: number },
    signal?: AbortSignal) => get<OptimizeResult>("/api/portfolio/optimize", { ...q }, signal),
  /** Bars + VIX for the older browser-side bucket model (src/ml/analyze.ts). */
  mlData: (symbol: string, q: { timeframe: string; extended: boolean }, signal?: AbortSignal) =>
    get<MlInput>(`/api/ml/data/${encodeURIComponent(symbol)}`, { ...q }, signal),
  /** Up to 5,000 completed K lines (+ warm-up), volume and VIX features for Analysis / Backtest (trained in the browser). */
  signalData: (symbol: string, q: { timeframe: string; extended: boolean }, signal?: AbortSignal) =>
    get<SignalInput>(`/api/ml/signal-data/${encodeURIComponent(symbol)}`, { ...q }, signal),
};

export const isAbort = (e: unknown) => (e as Error)?.name === "AbortError";
