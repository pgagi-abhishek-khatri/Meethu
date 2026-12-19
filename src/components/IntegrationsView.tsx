import type { ReactElement } from "react";
import { CalendarsPane } from "./integrations/CalendarsPane";

/**
 * Calendar connections. Meethu uses them to pick the right project for a call,
 * name the meeting and show what is coming up on Home.
 */
export default function IntegrationsView(): ReactElement {
  return (
    <div className="h-full min-h-0 overflow-y-auto px-8 pt-7 pb-10">
      <div className="mx-auto max-w-[920px]">
        <CalendarsPane title="Calendars" />
      </div>
    </div>
  );
}
