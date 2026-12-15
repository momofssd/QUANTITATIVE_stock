/** The admin's way to the strategy settings: "Admin" opens a password box; unlocked, "Lock" goes back to the guest view. */
import { useState, type FormEvent } from "react";
import type { AdminApi } from "../../hooks/useAdmin";

export function AdminLock({ a }: { a: AdminApi }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);
  const close = () => { setOpen(false); setText(""); setBad(false); };
  if (a.admin) return <button className="link al-link" onClick={a.lock} title="hide the strategy settings again (the guest view)">Admin · Lock</button>;
  if (!open) return <button className="link al-link" onClick={() => setOpen(true)} title="view and edit the strategy settings (password)">Admin</button>;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (a.unlock(text)) close(); else { setBad(true); setText(""); }
  };
  return (
    <form className="al-form" onSubmit={submit}>
      <input type="password" value={text} autoFocus autoComplete="off" placeholder="Admin password" aria-label="Admin password" aria-invalid={bad}
        onChange={(e) => { setText(e.target.value); setBad(false); }} onKeyDown={(e) => { if (e.key === "Escape") close(); }} />
      <button type="submit" className="btn btn-ghost">Unlock</button>
      <button type="button" className="link" onClick={close}>Cancel</button>
      {bad && <span className="down" role="alert">Wrong password</span>}
    </form>
  );
}
