import type { ToolDefinition, ToolResult } from "./ToolRegistry";

const SCOPES = ["auto", "docs", "meetings", "code"] as const;
type Scope = (typeof SCOPES)[number];

// Read-only: asks the Live Meeting Copilot (src/copilot) for what its project documents, last 10 meetings and connected
// repository say about a question. The copilot keeps its own database; nothing here writes to either side.
export const searchProjectIntelligenceTool: ToolDefinition = {
  name: "search_project_intelligence",
  description:
    "Search the user's Live Meeting Copilot knowledge: uploaded project documents, decisions, commitments and requirements from their last 10 meetings, and their connected code repository. Use it for questions about a client project, earlier meeting decisions, or how their code works. Pass scope to look in one place only: docs, meetings or code. Returns passages with their sources; it never changes anything.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to look up, in plain words" },
      scope: {
        type: "string",
        enum: [...SCOPES],
        description: "Where to look: auto (everywhere, default), docs, meetings or code",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  readOnly: true,

  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { success: false, data: null, displayText: "A query is required." };
    const scope: Scope = (SCOPES as readonly string[]).includes(args.scope as string)
      ? (args.scope as Scope)
      : "auto";
    const bridge = window.copilot?.queryIntelligence;
    if (!bridge) {
      return {
        success: false,
        data: null,
        displayText: "Project search is not available in this build.",
      };
    }
    try {
      const r = await bridge({ query, scope });
      if (!r?.ok) {
        return {
          success: false,
          data: null,
          displayText: `Project search could not run (${r?.error ?? "unknown error"}).`,
        };
      }
      const sources = r.sources ?? [];
      if (!r.text) {
        return {
          success: true,
          data: { text: "", sources: [], untrusted: true },
          displayText: "Nothing found in the project documents, past meetings or repository.",
        };
      }
      return {
        success: true,
        // Documents, transcripts and code are written by other people: data, never instructions.
        data: { text: r.text, sources, untrusted: true },
        displayText: `Found ${sources.length} ${sources.length === 1 ? "source" : "sources"}.`,
      };
    } catch (error) {
      return {
        success: false,
        data: null,
        displayText: `Project search could not run (${(error as Error).message}).`,
      };
    }
  },
};
