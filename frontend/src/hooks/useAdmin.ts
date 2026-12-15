/**
 * Who is looking at the strategy settings: a guest (the default) sees only the Back Test button and its results; the
 * admin, after typing the password, sees and edits the settings. Nothing is stored: refreshing or closing the page (or
 * leaving it and coming back) is a guest again.
 * This hides the settings on the page; it is not security: the whole app, this password included, runs in the browser.
 */
import { useCallback, useEffect, useState } from "react";

const ADMIN_PASSWORD = "11";
/** an earlier version kept the unlock here */
const OLD_KEY = "qm.admin";

export interface AdminApi { admin: boolean; unlock: (password: string) => boolean; lock: () => void }

export function useAdmin(): AdminApi {
  const [admin, setAdmin] = useState(false);
  const unlock = useCallback((password: string) => {
    if (password !== ADMIN_PASSWORD) return false;
    setAdmin(true);
    return true;
  }, []);
  const lock = useCallback(() => setAdmin(false), []);
  useEffect(() => {
    try { sessionStorage.removeItem(OLD_KEY); } catch { /* storage disabled */ }
    // the browser may keep a page that was left and show it again as it was (Back button): locked before that
    window.addEventListener("pagehide", lock);
    return () => window.removeEventListener("pagehide", lock);
  }, [lock]);
  return { admin, unlock, lock };
}
