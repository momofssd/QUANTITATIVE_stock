/** Page from the URL hash: "#/portfolio" -> Portfolio Strategy, "#/benchmark" -> Backtest Benchmark, anything else -> Quote & Chart. */
import { useEffect, useState } from "react";

export type Page = "chart" | "benchmark" | "portfolio";

const pageOf = (hash: string): Page =>
  hash.startsWith("#/portfolio") ? "portfolio" : hash.startsWith("#/benchmark") ? "benchmark" : "chart";

export function useRoute(): Page {
  const [page, setPage] = useState<Page>(() => pageOf(window.location.hash));
  useEffect(() => {
    const on = () => {
      const p = pageOf(window.location.hash);
      setPage((old) => {
        if (old !== p) window.scrollTo(0, 0);
        return p;
      });
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return page;
}
