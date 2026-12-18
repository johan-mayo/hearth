// The one notice about backups, at the foot of the page: when the newest is more than 3 days old, or there is none. Hearth only knows when
// they were made, from their names; making them is `fin backup`, on a timer.
import { useEffect, useState } from "react";
import { WarnIcon } from "./views.tsx";

interface BackupState { newest_at: string | null; old: boolean }

export function BackupNotice() {
  const [state, setState] = useState<BackupState | null>(null);
  useEffect(() => {
    fetch("api/backup").then((res) => (res.ok ? res.json() : null)).then(setState).catch(() => { /* the server is away; the page says so elsewhere */ });
  }, []);
  if (!state?.old) return null;
  const when = state.newest_at && new Date(state.newest_at).toLocaleDateString([], { day: "numeric", month: "long", year: "numeric" });
  return (
    <div className="notice warn" role="status"><WarnIcon />
      <span><b>{when ? `The newest backup is from ${when}.` : "No backup has been made yet."}</b> Make one with <code>fin backup</code>, and check that its timer runs.</span>
    </div>
  );
}
