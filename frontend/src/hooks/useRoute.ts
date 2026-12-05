/** Page from the URL hash: "#/portfolio" -> Portfolio Strategy, anything else -> Quote & Chart. */
import { useEffect, useState } from "react";

export type Page = "chart" | "portfolio";

const pageOf = (hash: string): Page =>
  hash.startsWith("#/portfolio") ? "portfolio" : "chart";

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
