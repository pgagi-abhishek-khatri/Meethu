import type { ReactElement } from "react";
import { CalendarsPane } from "./integrations/CalendarsPane";
import { PgagiPane } from "./integrations/PgagiPane";

/**
 * Connections: PGAGI Workspace (tickets and chat the copilot reads) and calendars (which pick the
 * right project for a call, name the meeting and show what is coming up on Home).
 */
export default function IntegrationsView(): ReactElement {
  return (
    <div className="h-full min-h-0 overflow-y-auto px-8 pt-7 pb-10">
      <div className="mx-auto max-w-[920px] space-y-10">
        <PgagiPane />
        <CalendarsPane title="Calendars" />
      </div>
    </div>
  );
}
