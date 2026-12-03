/** The page-level message bar: errors (red) and warnings (amber), including friendly API error text. */
import { useCallback, useState } from "react";
import type { ApiError } from "../services/api";

export type BannerKind = "error" | "warn";
export interface BannerState {
  kind: BannerKind;
  title?: string;
  message: string;
  /** Show the .env setup hint. */
  envHint?: boolean;
  /** Who raised it (e.g. "portfolio-dca"): clearFrom(source) removes it only if it is still that one's message. */
  source?: string;
}

export function useBanner() {
  const [banner, setBanner] = useState<BannerState | null>(null);

  const show = useCallback((b: BannerState | null) => setBanner(b), []);
  /** Clear the chart page's messages (a quote loaded, dates fixed). A message with a `source` stays: only that
   *  source's own success clears it (clearFrom), so e.g. a quote loading cannot hide a Portfolio error. */
  const clear = useCallback(() => setBanner((b) => (b?.source ? b : null)), []);
  /** Clear the banner only if `source` raised it (a later success there should not hide someone else's message). */
  const clearFrom = useCallback((source: string) => setBanner((b) => (b?.source === source ? null : b)), []);

  const showApiError = useCallback((e: ApiError | { status: number; message?: string }, source?: string) => {
    if (e.status === 503) {
      setBanner({ kind: "error", title: "Alpaca credentials missing.", message: "", envHint: true, source });
    } else if (e.status === 401 || e.status === 403) {
      setBanner({
        kind: "error", title: "Alpaca rejected the request.",
        message: `${e.message ?? ""} Check that the key/secret in .env are correct and match the endpoint (paper vs live).`,
        source,
      });
    } else if (e.status === 404) {
      setBanner({ kind: "warn", message: e.message ?? "Not found", source });
    } else {
      setBanner({ kind: "error", message: e.message ?? "Request failed", source });
    }
  }, []);

  return { banner, show, clear, clearFrom, showApiError };
}

export type BannerApi = ReturnType<typeof useBanner>;
