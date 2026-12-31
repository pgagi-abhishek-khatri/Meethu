import { ToolRegistry } from "./ToolRegistry";
import { searchNotesTool } from "./searchNotesTool";
import { getNoteTool } from "./getNoteTool";
import { createNoteTool } from "./createNoteTool";
import { updateNoteTool } from "./updateNoteTool";
import { listFoldersTool } from "./listFoldersTool";
import { searchProjectIntelligenceTool } from "./copilotIntelligenceTool";
import { clipboardTool } from "./clipboardTool";
import { calendarTool } from "./calendarTool";
import { calendarAvailabilityTool } from "./calendarAvailabilityTool";

export { ToolRegistry } from "./ToolRegistry";
export type { ToolDefinition, ToolResult } from "./ToolRegistry";

interface ToolRegistrySettings {
  calendarConnected: boolean;
  /** Leaves out update_note, for a turn that must not change any note. */
  keepNotesUnchanged?: boolean;
  /** The Live Meeting Copilot bridge is present: offers read-only search over its documents, meetings and repo. */
  projectIntelligence?: boolean;
}

export function createToolRegistry(settings: ToolRegistrySettings): ToolRegistry {
  const registry = new ToolRegistry();
  const tools = [
    searchNotesTool,
    getNoteTool,
    createNoteTool,
    !settings.keepNotesUnchanged && updateNoteTool,
    listFoldersTool,
    clipboardTool,
    settings.projectIntelligence && searchProjectIntelligenceTool,
    settings.calendarConnected && calendarTool,
    settings.calendarConnected && calendarAvailabilityTool,
  ];
  for (const tool of tools) if (tool) registry.register(tool);
  return registry;
}
