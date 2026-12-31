/**
 * What the assistant can't do in this conversation. Named in the system prompt
 * so the model tells the user how to turn a capability on instead of claiming
 * it's impossible.
 */
export interface UnavailableCapability {
  name: string;
  /** Where in the app the user connects it, as the UI labels it. */
  where: string;
}

export function resolveUnavailableCapabilities(input: {
  calendarConnected: boolean;
  calendarsLocation: string;
}): UnavailableCapability[] {
  return input.calendarConnected ? [] : [{ name: "Calendar", where: input.calendarsLocation }];
}

export function describeUnavailable(unavailable: ReadonlyArray<UnavailableCapability>): string {
  if (unavailable.length === 0) return "";
  return (
    "Not available in this conversation. If the user asks for one of these, briefly tell them " +
    "how to enable it instead of attempting it or saying it's impossible:\n" +
    unavailable
      .map(({ name, where }) => `- ${name}: not connected; the user can connect it in ${where}.`)
      .join("\n")
  );
}
