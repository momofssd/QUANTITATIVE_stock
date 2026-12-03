/**
 * "Momentum vs previous K lines" (Current K panel): is the current K line moving toward a short-term BUY compared
 * with the K lines before it? The model's P on the last K lines - all scored by TODAY's model, so the change comes
 * from the K lines, not from a retrain - against its threshold, plus RSI / MACD price momentum and a verdict.
 */
import { MARK } from "../../chart/markers";
import type { AnalysisResult, CurrentSignal, TargetKey } from "../../types/api";

const LOOK = 5;          // compare with the K line this many bars back
const MOVE = 0.02;       // a model's P must move at least 2 pts to count as moving
const VERDICT = 3;       // overall: the BUY model's P moved at least 3 pts

const pts = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v * 100).toFixed(1)}`;
const pc = (v: number) => `${Math.round(v * 100)}%`;

interface Row { key: TargetKey; label: string; side: "buy" | "sell"; c: CurrentSignal }

function stats(c: CurrentSignal) {
  const r = c.recent;
  const now = r[r.length - 1].prob;
  const prev = r.length > 1 ? r[r.length - 2].prob : now;
  const back = r[Math.max(0, r.length - 1 - LOOK)].prob;
  return { now, d1: now - prev, d5: now - back, gap: c.threshold - now };
}

function status(row: Row): { text: string; tone: string } {
  const { c, label, side } = row;
  const s = stats(c);
  if (c.signal) return { text: `${label} now`, tone: side };
  if (s.d5 >= MOVE) {
    return s.gap > 0 ? { text: `approaching - ${(s.gap * 100).toFixed(1)} pts below the threshold`, tone: side }
      : { text: "above the threshold - waiting for the setup", tone: side };
  }
  if (s.d5 <= -MOVE) return { text: "moving away", tone: "away" };
  return { text: "flat", tone: "" };
}

/** Tiny line of P over the last K lines with the threshold dashed. */
function Spark({ c, side }: { c: CurrentSignal; side: "buy" | "sell" }) {
  const w = 96, h = 22;
  const vals = c.recent.map((x) => x.prob);
  const lo = Math.min(...vals, c.threshold) - 0.02, hi = Math.max(...vals, c.threshold) + 0.02;
  const y = (v: number) => h - 2 - ((v - lo) / (hi - lo || 1)) * (h - 4);
  const x = (i: number) => 2 + (i / Math.max(1, vals.length - 1)) * (w - 4);
  return (
    <svg className={`mom-spark ${side}`} width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <line x1={0} x2={w} y1={y(c.threshold)} y2={y(c.threshold)} className="thr" />
      <polyline points={vals.map((v, i) => `${x(i)},${y(v)}`).join(" ")} />
      <circle cx={x(vals.length - 1)} cy={y(vals[vals.length - 1])} r={2.4} />
    </svg>
  );
}

export function MomentumBox({ r }: { r: AnalysisResult }) {
  const c0 = r.targets.short?.current;
  const rows: Row[] = c0 && c0.recent?.length ? [{ key: "short", label: "BUY", side: "buy", c: c0 }] : [];
  if (rows.length === 0) return null;
  const buyPush = stats(rows[0].c).d5;
  const score = buyPush * 100;
  const verdict = score >= VERDICT ? { tone: "buy", text: "Momentum is moving toward a short-term BUY" }
    : score <= -VERDICT ? { tone: "sell", text: "Momentum is moving away from a short-term BUY" }
      : { tone: "flat", text: "No clear shift toward or away from a short-term BUY" };

  const km = r.k_momentum ?? [];
  const kNow = km[km.length - 1];
  const kBack = km[Math.max(0, km.length - 1 - LOOK)];
  const rsiDir = kNow?.rsi != null && kBack?.rsi != null ? kNow.rsi - kBack.rsi : null;
  const macdPrev = km.length > 1 ? km[km.length - 2].macd_hist_atr : null;
  const macdDir = kNow?.macd_hist_atr != null && macdPrev != null ? kNow.macd_hist_atr - macdPrev : null;

  return (
    <div className={`mom ${verdict.tone}`}>
      <div className="mom-h">
        <b>{verdict.text}</b>
        <small>
          compared with the previous K lines (last {rows[0].c.recent.length}, all scored by today's model) · BUY model
          {" "}{pts(buyPush)} pts over the last {LOOK} K lines
        </small>
      </div>
      <div className="table-scroll">
        <table className="grid mom-t">
          <thead>
            <tr>
              <th className="l">Model</th><th className="l">P, last {rows[0].c.recent.length} K lines</th><th>Now</th>
              <th>Threshold</th><th>vs previous K</th><th>vs {LOOK} K ago</th><th className="l">Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const s = stats(row.c);
              const st = status(row);
              return (
                <tr key={row.key}>
                  <td className="l"><span className={`mark-chip mark-${row.key}`}>{MARK[row.key].text}</span></td>
                  <td className="l"><Spark c={row.c} side={row.side} /></td>
                  <td><b>{pc(s.now)}</b></td>
                  <td>{pc(row.c.threshold)}</td>
                  <td className={s.d1 > 0 ? "up" : s.d1 < 0 ? "down" : ""}>{pts(s.d1)} pts</td>
                  <td className={s.d5 > 0 ? "up" : s.d5 < 0 ? "down" : ""}><b>{pts(s.d5)} pts</b></td>
                  <td className={`l mom-st ${st.tone}`}>{st.text}{!row.c.setup && !row.c.signal ? " · no setup now" : ""}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {kNow && (
        <p className="ta-note mom-price">
          Price momentum: RSI(14) <b>{kNow.rsi ?? "—"}</b>
          {rsiDir !== null && <> ({rsiDir >= 0 ? "up" : "down"} {Math.abs(rsiDir).toFixed(1)} vs {LOOK} K ago)</>}
          {" "}· MACD histogram <b>{kNow.macd_hist_atr?.toFixed(2) ?? "—"} ATR</b>
          {macdDir !== null && <> ({macdDir >= 0 ? "rising" : "falling"} vs the previous K)</>}.
          {" "}A rising P is toward a short-term BUY; a BUY still needs its setup on the K line. (The long-term BUY L
          is a rule on reward / risk, shown below.)
        </p>
      )}
    </div>
  );
}
