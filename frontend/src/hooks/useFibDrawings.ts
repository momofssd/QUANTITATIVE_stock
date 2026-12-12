/** The Fibonacci retracements / extensions the user drew on the chart by clicking two points, saved per symbol. */
import { useCallback, useEffect, useState } from "react";
import type { FreeFib } from "../chart/fibonacci";
import { load, save } from "../lib/storage";

const key = (symbol: string) => `fibDraw.${symbol.toUpperCase()}`;
const valid = (f: FreeFib) => (f.kind === "retrace" || f.kind === "extend") && [f.t1, f.p1, f.t2, f.p2].every(Number.isFinite);

export function useFibDrawings(symbol: string | undefined) {
  const [list, setList] = useState<FreeFib[]>([]);
  useEffect(() => { setList(symbol ? load<FreeFib[]>(key(symbol), []).filter(valid) : []); }, [symbol]);
  const put = useCallback((next: (l: FreeFib[]) => FreeFib[]) => {
    if (!symbol) return;
    setList((l) => { const n = next(l); save(key(symbol), n); return n; });
  }, [symbol]);
  return {
    list,
    add: useCallback((f: FreeFib) => put((l) => [...l, f]), [put]),
    undo: useCallback(() => put((l) => l.slice(0, -1)), [put]),
    clear: useCallback(() => put(() => []), [put]),
  };
}
