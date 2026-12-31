import { useCallback, useEffect, useState, type ReactElement } from "react";
import { Loader2, RefreshCw } from "../icons";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { SettingsPanel, SettingsPanelRow } from "../ui/SettingsSection";
import { IntegrationsPane } from "./IntegrationsPane";
import type { PgagiMyWork, PgagiProject, PgagiStatus, PgagiTicket } from "../copilot/copilotApi";

// Copilot UI strings are plain English for now (not i18n yet), like the Copilot page.
const CONNECT_ERRORS: Record<string, string> = {
  oauth_denied: "PGAGI Workspace wasn't connected because access wasn't allowed.",
  oauth_timeout: "Signing in took too long. Try again.",
  oauth_state_mismatch: "That sign-in link was out of date. Try again.",
  oauth_cancelled: "Sign-in was cancelled.",
  ports_busy: "Another app is using the ports Meethu needs to sign in. Close it and try again.",
  token_exchange_failed: "PGAGI Workspace didn't finish connecting. Try again.",
  server_error: "PGAGI Workspace didn't finish connecting. Try again.",
};
const READ_ERRORS: Record<string, string> = {
  reconnect_needed: "PGAGI Workspace needs to be reconnected.",
  network: "Couldn't reach PGAGI Workspace.",
  rate_limited: "PGAGI Workspace is busy. Try again shortly.",
  forbidden: "PGAGI Workspace refused the request.",
};

const BUCKETS = [
  ["overdue", "Overdue"],
  ["today", "Today"],
  ["this_week", "This week"],
] as const;

function TicketRow({ ticket }: { ticket: PgagiTicket }): ReactElement {
  return (
    <li className="flex items-baseline gap-2 py-1 text-xs">
      <span className="font-mono text-muted-foreground shrink-0">{ticket.key}</span>
      <span className="min-w-0 flex-1 truncate text-foreground/90" title={ticket.title}>
        {ticket.title}
      </span>
      <span className="shrink-0 text-muted-foreground/70">
        {ticket.status.replace("_", " ")}
        {ticket.dueDate ? ` · due ${ticket.dueDate}` : ""}
      </span>
    </li>
  );
}

/** PGAGI Workspace: sign in once, read-only. The copilot reads tickets and chat from it when asked. */
export function PgagiPane(): ReactElement | null {
  const api = window.copilot?.pgagi;
  const [status, setStatus] = useState<PgagiStatus | null>(null);
  const [error, setError] = useState("");
  const [work, setWork] = useState<PgagiMyWork | null>(null);
  const [projects, setProjects] = useState<PgagiProject[]>([]);
  const [readError, setReadError] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setReadError("");
    const [w, p] = await Promise.all([api.myWork(), api.projects()]);
    setLoading(false);
    if (w.ok) setWork(w.data);
    if (p.ok) setProjects(p.data);
    const failed = [w, p].find((r) => r.ok === false);
    if (failed?.ok === false)
      setReadError(READ_ERRORS[failed.errorCode] ?? "Couldn't read PGAGI Workspace.");
    void api.status().then(setStatus); // a read can find the login gone
  }, [api]);

  useEffect(() => {
    if (!api) return undefined;
    void api.status().then(setStatus);
    return api.onStatus(setStatus);
  }, [api]);

  const ready = Boolean(status?.connected && !status.needsReconnect);
  useEffect(() => {
    if (ready) void load();
    else {
      setWork(null);
      setProjects([]);
    }
  }, [ready, load]);

  if (!api) return null;

  const connect = async (): Promise<void> => {
    setError("");
    const result = await api.connect();
    if (result.status === "failed" && result.errorCode !== "oauth_cancelled") {
      setError(CONNECT_ERRORS[result.errorCode] ?? "Couldn't connect PGAGI Workspace. Try again.");
    }
  };

  const connecting = Boolean(status?.connecting);
  const open = work ? BUCKETS.flatMap(([key]) => work.buckets[key] ?? []) : [];

  return (
    <IntegrationsPane
      title="PGAGI Workspace"
      description="Read-only. During a meeting, ask or press Help and the copilot checks your tickets and project chat before it answers. Nothing is ever written to PGAGI."
      actions={
        ready ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            className="gap-1.5 text-muted-foreground"
          >
            {loading ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RefreshCw className="h-3 w-3" />
            )}
            Refresh
          </Button>
        ) : undefined
      }
    >
      <SettingsPanel>
        <SettingsPanelRow>
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-foreground">
                {ready ? `Connected as ${status?.name ?? status?.email}` : "Not connected"}
              </p>
              <p className="text-xs text-muted-foreground/70 mt-0.5 leading-relaxed">
                {status?.needsReconnect
                  ? "PGAGI Workspace needs to be reconnected."
                  : connecting
                    ? "Finish signing in in your browser…"
                    : ready
                      ? `${status?.email ?? ""}${status?.role ? ` · ${status.role}` : ""}`
                      : "You sign in on PGAGI's own page. Meethu never sees your password."}
              </p>
            </div>
            {ready && (
              <Badge variant="success" className="shrink-0">
                Connected
              </Badge>
            )}
            {connecting ? (
              <Button size="sm" variant="outline" onClick={() => void api.cancelConnect()}>
                Cancel
              </Button>
            ) : ready ? (
              <Button size="sm" variant="outline" onClick={() => void api.disconnect()}>
                Disconnect
              </Button>
            ) : (
              <Button size="sm" onClick={() => void connect()}>
                {status?.needsReconnect ? "Reconnect" : "Connect"}
              </Button>
            )}
          </div>
          {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
        </SettingsPanelRow>
        {ready && (
          <SettingsPanelRow>
            {readError && <p className="mb-2 text-xs text-destructive">{readError}</p>}
            <p className="text-xs font-semibold text-foreground">Your open work</p>
            {open.length === 0 ? (
              <p className="text-xs text-muted-foreground/70 mt-1">
                {loading ? "Loading…" : "Nothing overdue, due today or due this week."}
              </p>
            ) : (
              <ul className="mt-1 divide-y divide-border/40">
                {open.slice(0, 8).map((t) => (
                  <TicketRow key={t.key} ticket={t} />
                ))}
              </ul>
            )}
            {projects.length > 0 && (
              <p className="mt-3 text-xs text-muted-foreground/80 leading-relaxed">
                <span className="font-semibold text-foreground">Projects: </span>
                {projects
                  .filter((p) => p.status === "active")
                  .map((p) => p.name)
                  .join(", ")}
              </p>
            )}
          </SettingsPanelRow>
        )}
      </SettingsPanel>
    </IntegrationsPane>
  );
}
