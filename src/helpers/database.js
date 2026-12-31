class DatabaseManager {
  constructor() {
    this.db = null;
    this.activeAccountId = null;
    this.initDatabase();
  }

  setActiveAccountId(accountId) {
    this.activeAccountId =
      typeof accountId === "string" && accountId.trim().length > 0 ? accountId.trim() : null;
  }

  _accountScopeCondition(tableName) {
    return {
      sql: `((${tableName}.account_id IS NULL AND EXISTS (
        SELECT 1 FROM spaces account_scope_space
        WHERE account_scope_space.id = ${tableName}.space_id
          AND account_scope_space.kind = 'private'
      )) OR ${tableName}.account_id = ? OR EXISTS (
        SELECT 1
        FROM spaces account_scope_space
        JOIN space_accounts account_scope_membership
          ON account_scope_membership.space_id = account_scope_space.id
        WHERE account_scope_space.id = ${tableName}.space_id
          AND account_scope_space.kind = 'team'
          AND account_scope_membership.account_id = ?
      ))`,
      params: [this.activeAccountId, this.activeAccountId],
    };
  }

  _accountIdForSpace(spaceId) {
    const space = this.db.prepare("SELECT kind FROM spaces WHERE id = ?").get(spaceId);
    return space?.kind === "team" ? null : this.activeAccountId;
  }

  _getFolderInAccountScope(id) {
    const accountScope = this._accountScopeCondition("folders");
    return (
      this.db
        .prepare(`SELECT * FROM folders WHERE id = ? AND ${accountScope.sql}`)
        .get(id, ...accountScope.params) || null
    );
  }

  // Child notes owned by another local account are invisible to the active
  // scope, so a folder removal must release them to the space root — never
  // delete them (or their conversations, speaker rows, or cloud tombstones)
  // with the folder. Run this before any statement that targets the folder's
  // children, so plain `folder_id = ?` filters only ever see in-scope rows.
  _releaseOutOfScopeChildNotes(folderId) {
    const accountScope = this._accountScopeCondition("notes");
    const outOfScopeIds = this.db
      .prepare(
        `SELECT id FROM notes
         WHERE folder_id = ? AND id NOT IN (
           SELECT id FROM notes WHERE folder_id = ? AND ${accountScope.sql}
         )`
      )
      .all(folderId, folderId, ...accountScope.params)
      .map((row) => row.id);
    if (outOfScopeIds.length === 0) return [];
    const placeholders = outOfScopeIds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE notes
         SET folder_id = NULL, sync_status = 'pending', updated_at = datetime('now')
         WHERE id IN (${placeholders})`
      )
      .run(...outOfScopeIds);
    return this.db
      .prepare(`SELECT * FROM notes WHERE id IN (${placeholders})`)
      .all(...outOfScopeIds);
  }

  _releaseActiveSpaceMembershipIfShared(spaceId) {
    if (!this.activeAccountId) return false;
    const otherMembership = this.db
      .prepare(
        `SELECT 1 FROM space_accounts
         WHERE space_id = ? AND account_id != ?
         LIMIT 1`
      )
      .get(spaceId, this.activeAccountId);
    if (!otherMembership) return false;
    this.db
      .prepare("DELETE FROM space_accounts WHERE space_id = ? AND account_id = ?")
      .run(spaceId, this.activeAccountId);
    return true;
  }
}

// Domain methods, one file each under ./database.
Object.assign(
  DatabaseManager.prototype,
  require("./database/schema"),
  require("./database/transcriptions"),
  require("./database/analytics"),
  require("./database/dictionary"),
  require("./database/notes"),
  require("./database/noteSync"),
  require("./database/folders"),
  require("./database/spaces"),
  require("./database/actions"),
  require("./database/conversations"),
  require("./database/calendar"),
  require("./database/speakers")
);

module.exports = DatabaseManager;
