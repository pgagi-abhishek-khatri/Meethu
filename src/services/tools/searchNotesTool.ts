import type { SpaceItem } from "../../types/electron";
import type { ToolDefinition, ToolResult } from "./ToolRegistry";
import { resolveSpace } from "./utils";

export const MAX_CONTENT_LENGTH = 500;

export const searchNotesTool: ToolDefinition = {
  name: "search_notes",
  description:
    "Search the user's notes by keyword: use words the notes would contain. Searches every space the user can access by default; pass space to search within a single space. Returns matching notes with title, date, space, and a preview of content.",
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "The search query to find relevant notes",
      },
      limit: {
        type: "number",
        description: "Maximum number of results to return (default 5)",
      },
      space: {
        type: "string",
        description: "Space name to search within. Omit to search all accessible spaces.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  readOnly: true,

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const query = args.query as string;
    const limit = typeof args.limit === "number" ? args.limit : 5;
    try {
      const spaces = (await window.electronAPI.getSpaces?.()) ?? [];
      let space: SpaceItem | undefined;
      if (args.space) {
        const resolved = resolveSpace(spaces, args.space as string);
        if (resolved.error) return { success: false, data: null, displayText: resolved.error };
        space = resolved.space;
      }
      const notes = await window.electronAPI.searchNotes(query, limit, space?.id ?? null, null);
      const spaceNameById = new Map(spaces.map((s) => [s.id, s.name]));
      const where = space ? ` in ${space.name}` : "";
      return {
        success: true,
        data: notes.map((note) => ({
          id: note.id,
          title: note.title,
          date: note.created_at,
          type: note.note_type,
          space: spaceNameById.get(note.space_id) ?? null,
          content: (note.enhanced_content || note.content).slice(0, MAX_CONTENT_LENGTH),
        })),
        displayText: notes.length
          ? `Found ${notes.length} note${notes.length === 1 ? "" : "s"} for "${query}"${where}`
          : `No notes found for "${query}"${where}`,
      };
    } catch (error) {
      return {
        success: false,
        data: null,
        displayText: `Failed to search notes: ${(error as Error).message}`,
      };
    }
  },
};
