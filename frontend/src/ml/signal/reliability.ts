import type { TargetResult } from "./engine";

/**
 * Is a target's selected model worth anything on the untouched test period?
 * useful = ranks well (test AUC >= 0.60) AND beats the base rate's Brier score by >= 1% (Brier skill).
 */
export function reliability(t: TargetResult): { ok: boolean; level: "useful" | "weak" | "none"; text: string } {
  const m = t.test;
  const bss = m.brier_base > 0 ? 1 - m.brier / m.brier_base : 0;
  const brierOk = bss >= 0.01, aucOk = (m.auc ?? 0) >= 0.6;
  const nums = `AUC ${m.auc?.toFixed(2) ?? "—"}, Brier ${m.brier.toFixed(3)} vs ${m.brier_base.toFixed(3)} for the base rate`;
  if (brierOk && aucOk) return { ok: true, level: "useful", text: `useful out of sample (${nums})` };
  if (aucOk || brierOk) return { ok: false, level: "weak", text: `weak out of sample (${nums})` };
  return { ok: false, level: "none", text: `no better than the base rate out of sample (${nums})` };
}
