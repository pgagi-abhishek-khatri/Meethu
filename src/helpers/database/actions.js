const { randomUUID } = require("crypto");
const debugLogger = require("../debugLogger");
const { BUILTIN_ACTIONS, NOTE_ACTION_LIMITS } = require("../builtinActions");
const { normalizeSections } = require("../templatePrompts");

// Validates and normalizes the editable fields of a note template or action.
function resolveActionFields(kind, fields) {
  const name = (fields.name || "").trim();
  const description = (fields.description || "").trim();
  const prompt = (fields.prompt || "").trim();
  const sections = kind === "template" ? normalizeSections(fields.sections) : [];
  const output = kind === "action" ? fields.output || "chat" : null;
  if (!name) return { error: "Name is required" };
  if (kind === "action" && !prompt) return { error: "Action prompt is required" };
  if (kind === "template" && !prompt && sections.length === 0) {
    return { error: "A template needs instructions or a section" };
  }
  if (output !== null && output !== "summary" && output !== "chat") {
    return { error: "Unknown action output" };
  }
  const limits = NOTE_ACTION_LIMITS;
  if (
    name.length > limits.name ||
    description.length > limits.description ||
    prompt.length > limits.prompt ||
    sections.length > limits.sections ||
    sections.some(
      (section) =>
        section.heading.length > limits.heading || section.instruction.length > limits.instruction
    )
  ) {
    return { error: "Too long" };
  }
  return {
    name,
    description,
    prompt,
    sections: sections.length > 0 ? JSON.stringify(sections) : null,
    output,
  };
}

function toActionItem(row) {
  if (!row) return null;
  let sections = null;
  try {
    sections = row.sections ? JSON.parse(row.sections) : null;
  } catch {
    sections = null;
  }
  // Destinations are fixed by built-in identity, never by editable copy or stored output.
  const builtin = BUILTIN_ACTIONS.find((action) => action.translationKey === row.translation_key);
  const output =
    row.kind === "template" ? null : builtin?.output === "summary" ? "summary" : "chat";
  return { ...row, sections, output };
}

module.exports = {
  getActions() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare("SELECT * FROM actions ORDER BY sort_order ASC, created_at ASC")
        .all()
        .map(toActionItem);
    } catch (error) {
      debugLogger.error("Error getting actions", { error: error.message }, "notes");
      throw error;
    }
  },

  getAction(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return toActionItem(this.db.prepare("SELECT * FROM actions WHERE id = ?").get(id));
    } catch (error) {
      debugLogger.error("Error getting action", { error: error.message }, "notes");
      throw error;
    }
  },

  createAction(
    name,
    description,
    prompt,
    icon = "sparkles",
    { kind = "template", sections, output } = {}
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (kind !== "template" && kind !== "action") {
        return { success: false, error: "Unknown action kind" };
      }
      const fields = resolveActionFields(kind, { name, description, prompt, sections, output });
      if (fields.error) return { success: false, error: fields.error };
      const maxOrder = this.db.prepare("SELECT MAX(sort_order) as max_order FROM actions").get();
      const sortOrder = (maxOrder?.max_order ?? 0) + 1;
      const result = this.db
        .prepare(
          "INSERT INTO actions (name, description, prompt, icon, sort_order, client_id, kind, sections, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          fields.name,
          fields.description,
          fields.prompt,
          icon || "sparkles",
          sortOrder,
          randomUUID(),
          kind,
          fields.sections,
          fields.output
        );
      const action = toActionItem(
        this.db.prepare("SELECT * FROM actions WHERE id = ?").get(result.lastInsertRowid)
      );
      return { success: true, action };
    } catch (error) {
      debugLogger.error("Error creating action", { error: error.message }, "notes");
      throw error;
    }
  },

  // A row's kind and client id never change; every other field is replaced by
  // the update or kept, then validated as a whole.
  updateAction(id, updates) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const current = this.getAction(id);
      if (!current) return { success: false, error: "Action not found" };
      const merged = { ...current };
      for (const key of [
        "name",
        "description",
        "prompt",
        "icon",
        "sort_order",
        "sections",
        "output",
      ]) {
        if (updates[key] !== undefined) merged[key] = updates[key];
      }
      const fields = resolveActionFields(current.kind, merged);
      if (fields.error) return { success: false, error: fields.error };
      this.db
        .prepare(
          "UPDATE actions SET name = ?, description = ?, prompt = ?, icon = ?, sort_order = ?, sections = ?, output = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        )
        .run(
          fields.name,
          fields.description,
          fields.prompt,
          merged.icon,
          merged.sort_order,
          fields.sections,
          fields.output,
          id
        );
      return { success: true, action: this.getAction(id) };
    } catch (error) {
      debugLogger.error("Error updating action", { error: error.message }, "notes");
      throw error;
    }
  },

  deleteAction(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const action = this.db.prepare("SELECT * FROM actions WHERE id = ?").get(id);
      if (!action) return { success: false, error: "Action not found" };
      if (action.is_builtin) return { success: false, error: "Cannot delete built-in actions" };
      this.db.prepare("DELETE FROM actions WHERE id = ?").run(id);
      return { success: true, id };
    } catch (error) {
      debugLogger.error("Error deleting action", { error: error.message }, "notes");
      throw error;
    }
  },
};
