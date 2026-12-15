import { isDeepStrictEqual } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CompiledRuleAst,
  HandoffAuditEvent,
  InternalNote,
  OperatorDraft,
  OperatorId,
  OutboxAttempt,
  OutboxEvent,
  OutboxFaultMode,
  OutboxItem,
  ProviderSentRecord,
  RecordedRuleMove,
  RulePreviewResult,
  RuleUndoResult,
  SavedInboxRule,
  SplitId,
  ThreadAttachment,
  ThreadItem,
  ThreadMessage,
  WorkspaceStateResponse
} from "../shared/types.js";
import { compilePlainEnglishRule, evaluateRulePreview } from "./rulesEngine.js";
import { OPERATORS, SEED_OUTBOX, SEED_THREADS } from "./seedData.js";

export class HttpError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

export const LATEST_SCHEMA_VERSION = 3;

export class WorkbenchStore {
  readonly dbPath: string;
  readonly workspaceId = "tatem-bigsur-ops-v1";
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
    this.runMigrations();
    this.seedIfEmpty();
  }

  close(): void {
    this.db.close();
  }

  private withTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        thread_id TEXT PRIMARY KEY,
        split TEXT NOT NULL,
        original_split TEXT NOT NULL,
        split_revision INTEGER NOT NULL DEFAULT 1,
        subject TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        sender_email TEXT NOT NULL,
        snippet TEXT NOT NULL,
        received_at TEXT NOT NULL,
        unread INTEGER NOT NULL,
        reservation_code TEXT,
        property_name TEXT,
        rfc_headers_json TEXT NOT NULL,
        mailbox_owner_id TEXT NOT NULL,
        shared_with_json TEXT NOT NULL,
        revoked_operators_json TEXT NOT NULL,
        owner_id TEXT,
        claim_version INTEGER NOT NULL DEFAULT 1,
        claimed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        sender_name TEXT NOT NULL,
        sender_email TEXT NOT NULL,
        is_outbound INTEGER NOT NULL,
        sent_at TEXT NOT NULL,
        body TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attachments (
        attachment_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        size_label TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        scope TEXT NOT NULL,
        summary TEXT NOT NULL,
        content_text TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS thread_notes (
        note_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        author_id TEXT NOT NULL,
        body TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS operator_drafts (
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        operator_id TEXT NOT NULL,
        body TEXT NOT NULL,
        draft_revision INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        saved_offline INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (thread_id, operator_id)
      );

      CREATE TABLE IF NOT EXISTS operator_draft_revisions (
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        operator_id TEXT NOT NULL,
        last_revision INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, operator_id)
      );

      CREATE TABLE IF NOT EXISTS handoff_audit (
        event_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL,
        claim_version INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_items (
        outbox_id TEXT PRIMARY KEY,
        thread_id TEXT,
        to_name TEXT NOT NULL,
        to_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        message_id TEXT NOT NULL UNIQUE,
        draft_version INTEGER NOT NULL DEFAULT 1,
        in_flight_version INTEGER,
        delivered_version INTEGER,
        delivered_body TEXT,
        last_edited_device TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_attempts (
        attempt_id TEXT PRIMARY KEY,
        outbox_id TEXT NOT NULL REFERENCES outbox_items(outbox_id) ON DELETE CASCADE,
        submitted_version INTEGER NOT NULL,
        submitted_subject TEXT NOT NULL,
        submitted_body TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        message_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_events (
        event_id TEXT PRIMARY KEY,
        outbox_id TEXT NOT NULL REFERENCES outbox_items(outbox_id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        detail TEXT NOT NULL,
        device_id TEXT NOT NULL,
        draft_version INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mock_provider_sent (
        provider_message_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        message_id TEXT NOT NULL UNIQUE,
        to_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        draft_version INTEGER NOT NULL,
        accepted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbox_rules (
        rule_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL UNIQUE,
        ast_json TEXT NOT NULL,
        moves_json TEXT NOT NULL,
        moved_count INTEGER NOT NULL,
        protected_count INTEGER NOT NULL,
        applied_at TEXT NOT NULL,
        undone_at TEXT,
        restored_count INTEGER,
        skipped_count INTEGER,
        legacy_unsafe_undo INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  private tableHasColumn(table: string, column: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === column);
  }

  getSchemaVersion(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations")
      .get() as { v: number };
    return Number(row.v);
  }

  /**
   * Atomic, idempotent, versioned migration path from legacy pre-fix databases to v2.
   * Preserves all existing threads, drafts, notes, ownership, outbox records (without resending),
   * and converts legacy rule history conservatively so pre-upgrade rules never blindly overwrite splits.
   */
  private runMigrations(): void {
    const current = this.getSchemaVersion();
    if (current >= LATEST_SCHEMA_VERSION) return;

    this.withTx(() => {
      const appliedNow = this.getSchemaVersion();
      if (appliedNow >= LATEST_SCHEMA_VERSION) return;
      const ts = nowIso();

      if (appliedNow < 1) {
        this.db
          .prepare("INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial_base_schema', ?)")
          .run(ts);
      }

      if (appliedNow < 2) {
        // 1. threads.split_revision
        if (!this.tableHasColumn("threads", "split_revision")) {
          this.db.exec("ALTER TABLE threads ADD COLUMN split_revision INTEGER NOT NULL DEFAULT 1;");
        }

        // 2. operator_drafts.draft_revision
        if (!this.tableHasColumn("operator_drafts", "draft_revision")) {
          this.db.exec("ALTER TABLE operator_drafts ADD COLUMN draft_revision INTEGER NOT NULL DEFAULT 1;");
        }

        // 3. outbox_items immutable version/delivery tracking (conservative backfill, ZERO resends)
        const addedInFlight = !this.tableHasColumn("outbox_items", "in_flight_version");
        if (addedInFlight) {
          this.db.exec("ALTER TABLE outbox_items ADD COLUMN in_flight_version INTEGER;");
        }
        if (!this.tableHasColumn("outbox_items", "delivered_version")) {
          this.db.exec("ALTER TABLE outbox_items ADD COLUMN delivered_version INTEGER;");
        }
        if (!this.tableHasColumn("outbox_items", "delivered_body")) {
          this.db.exec("ALTER TABLE outbox_items ADD COLUMN delivered_body TEXT;");
        }

        if (addedInFlight) {
          const outboxRows = this.db
            .prepare("SELECT outbox_id, status, idempotency_key, message_id, draft_version, body FROM outbox_items")
            .all() as Array<Record<string, unknown>>;

          const findProvider = this.db.prepare(
            "SELECT draft_version, body FROM mock_provider_sent WHERE idempotency_key = ? OR message_id = ?"
          );
          const updateSent = this.db.prepare(
            "UPDATE outbox_items SET delivered_version = ?, delivered_body = ?, in_flight_version = NULL WHERE outbox_id = ?"
          );
          const updateInFlight = this.db.prepare(
            "UPDATE outbox_items SET in_flight_version = ? WHERE outbox_id = ?"
          );

          for (const row of outboxRows) {
            const status = String(row.status);
            const draftVer = Number(row.draft_version);
            if (status === "SENT") {
              const prov = findProvider.get(row.idempotency_key as string, row.message_id as string) as
                | { draft_version: number; body: string }
                | undefined;
              updateSent.run(
                prov ? Number(prov.draft_version) : draftVer,
                prov ? prov.body : (row.body as string),
                row.outbox_id as string
              );
            } else if (status === "SENDING" || status === "CHECKING_DELIVERY" || status === "NEEDS_REVIEW") {
              updateInFlight.run(draftVer, row.outbox_id as string);
            }
          }
        }

        // 4. outbox_attempts table (already created via CREATE TABLE IF NOT EXISTS in initSchema)

        // 5. inbox_rules migration from legacy previous_splits_json -> moves_json + legacy_unsafe_undo
        const hasLegacyPrevSplits = this.tableHasColumn("inbox_rules", "previous_splits_json");
        const hasMovesJson = this.tableHasColumn("inbox_rules", "moves_json");
        const hasLegacyFlag = this.tableHasColumn("inbox_rules", "legacy_unsafe_undo");

        if (hasLegacyPrevSplits || !hasMovesJson || !hasLegacyFlag) {
          this.db.exec(`
            CREATE TABLE inbox_rules_migrated (
              rule_id TEXT PRIMARY KEY,
              revision INTEGER NOT NULL UNIQUE,
              ast_json TEXT NOT NULL,
              moves_json TEXT NOT NULL,
              moved_count INTEGER NOT NULL,
              protected_count INTEGER NOT NULL,
              applied_at TEXT NOT NULL,
              undone_at TEXT,
              restored_count INTEGER,
              skipped_count INTEGER,
              legacy_unsafe_undo INTEGER NOT NULL DEFAULT 0
            );
          `);

          const legacyRows = this.db
            .prepare("SELECT * FROM inbox_rules ORDER BY revision ASC")
            .all() as Array<Record<string, unknown>>;

          const findThread = this.db.prepare("SELECT subject, split FROM threads WHERE thread_id = ?");
          const insertMigrated = this.db.prepare(`
            INSERT INTO inbox_rules_migrated (
              rule_id, revision, ast_json, moves_json, moved_count, protected_count,
              applied_at, undone_at, restored_count, skipped_count, legacy_unsafe_undo
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);

          for (const r of legacyRows) {
            let movesJson = (r.moves_json as string | undefined) ?? "[]";
            let isLegacyUnsafe = r.legacy_unsafe_undo ? 1 : 0;

            if (hasLegacyPrevSplits && !r.moves_json) {
              const prevMap = JSON.parse((r.previous_splits_json as string) || "{}") as Record<string, SplitId>;
              const ast = JSON.parse(r.ast_json as string) as CompiledRuleAst;
              const converted: RecordedRuleMove[] = Object.entries(prevMap).map(([threadId, previousSplit]) => {
                const live = findThread.get(threadId) as { subject: string; split: SplitId } | undefined;
                return {
                  threadId,
                  subject: live?.subject ?? threadId,
                  previousSplit,
                  resultingSplit: ast.targetSplit,
                  // Sentinel -1: pre-migration move lacks postMoveRevision history, so Undo is conservative
                  postMoveRevision: -1
                };
              });
              movesJson = JSON.stringify(converted);
              isLegacyUnsafe = 1;
            }

            insertMigrated.run(
              r.rule_id as string,
              Number(r.revision),
              r.ast_json as string,
              movesJson,
              Number(r.moved_count),
              Number(r.protected_count),
              r.applied_at as string,
              (r.undone_at as string | null) ?? null,
              r.restored_count === undefined ? null : (r.restored_count as number | null),
              r.skipped_count === undefined ? null : (r.skipped_count as number | null),
              isLegacyUnsafe
            );
          }

          this.db.exec("DROP TABLE inbox_rules;");
          this.db.exec("ALTER TABLE inbox_rules_migrated RENAME TO inbox_rules;");
        }

        this.db
          .prepare(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (2, 'add_revisions_outbox_attempts_and_safe_rule_undo', ?)"
          )
          .run(ts);
      }

      if (appliedNow < 3) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS operator_draft_revisions (
            thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
            operator_id TEXT NOT NULL,
            last_revision INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (thread_id, operator_id)
          );

          INSERT INTO operator_draft_revisions (thread_id, operator_id, last_revision, updated_at)
          SELECT thread_id, operator_id, draft_revision, updated_at
          FROM operator_drafts
          WHERE 1 = 1
          ON CONFLICT(thread_id, operator_id) DO UPDATE SET
            last_revision = CASE
              WHEN excluded.last_revision > operator_draft_revisions.last_revision
              THEN excluded.last_revision
              ELSE operator_draft_revisions.last_revision
            END,
            updated_at = excluded.updated_at;
        `);

        this.db
          .prepare(
            "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (3, 'add_monotonic_operator_draft_revisions', ?)"
          )
          .run(ts);
      }

      this.db.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION};`);
    });
  }

  private seedIfEmpty(): void {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM threads").get() as { cnt: number };
    if (row.cnt > 0) return;

    this.withTx(() => {
      const insertThread = this.db.prepare(`
        INSERT INTO threads (
          thread_id, split, original_split, split_revision, subject, sender_name, sender_email, snippet,
          received_at, unread, reservation_code, property_name, rfc_headers_json,
          mailbox_owner_id, shared_with_json, revoked_operators_json, owner_id, claim_version, claimed_at
        ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertMsg = this.db.prepare(`
        INSERT INTO messages (message_id, thread_id, sender_name, sender_email, is_outbound, sent_at, body)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const insertAtt = this.db.prepare(`
        INSERT INTO attachments (attachment_id, thread_id, filename, size_label, mime_type, scope, summary, content_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertNote = this.db.prepare(`
        INSERT INTO thread_notes (note_id, thread_id, author_id, body, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const insertAudit = this.db.prepare(`
        INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for (const t of SEED_THREADS) {
        insertThread.run(
          t.threadId,
          t.split,
          t.split,
          t.subject,
          t.senderName,
          t.senderEmail,
          t.snippet,
          t.receivedAt,
          t.unread ? 1 : 0,
          t.reservationCode,
          t.propertyName,
          JSON.stringify(t.rfcHeaders),
          t.mailboxOwnerId,
          JSON.stringify(t.sharedWith),
          JSON.stringify([]),
          t.ownerId,
          1,
          t.ownerId ? t.receivedAt : null
        );
        for (const m of t.messages) {
          insertMsg.run(
            m.messageId,
            t.threadId,
            m.senderName,
            m.senderEmail,
            m.isOutbound ? 1 : 0,
            m.sentAt,
            m.body
          );
        }
        for (const a of t.attachments) {
          insertAtt.run(
            a.attachmentId,
            t.threadId,
            a.filename,
            a.sizeLabel,
            a.mimeType,
            a.scope,
            a.summary,
            a.contentText
          );
        }
        for (const n of t.notes ?? []) {
          insertNote.run(n.noteId, t.threadId, n.authorId, n.body, "manual", n.createdAt);
        }
        if (t.sharedWith.length > 0) {
          insertAudit.run(
            makeId("aud"),
            t.threadId,
            t.mailboxOwnerId,
            "SHARED",
            `Shared conversation with ${t.sharedWith.map((id) => OPERATORS[id].name).join(", ")}.`,
            1,
            t.receivedAt
          );
        }
      }

      const insertOutbox = this.db.prepare(`
        INSERT INTO outbox_items (
          outbox_id, thread_id, to_name, to_email, subject, body, scheduled_for, status,
          idempotency_key, message_id, draft_version, in_flight_version, delivered_version,
          delivered_body, last_edited_device, attempt_count, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)
      `);
      const insertOutboxEvt = this.db.prepare(`
        INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      const seededAt = "2026-05-21T16:20:00Z";
      for (const o of SEED_OUTBOX) {
        insertOutbox.run(
          o.outboxId,
          o.threadId,
          o.toName,
          o.toEmail,
          o.subject,
          o.body,
          o.scheduledFor,
          "SCHEDULED",
          o.idempotencyKey,
          o.messageId,
          o.draftVersion,
          o.lastEditedDevice,
          0,
          null,
          seededAt
        );
        insertOutboxEvt.run(
          makeId("oevt"),
          o.outboxId,
          "SCHEDULED",
          `Queued durable Send Later item (${o.scheduledFor}) with idempotency key ${o.idempotencyKey}.`,
          o.lastEditedDevice,
          o.draftVersion,
          seededAt
        );
      }
    });
  }

  resetDemo(): void {
    this.withTx(() => {
      this.db.exec(`
        DELETE FROM handoff_audit;
        DELETE FROM operator_draft_revisions;
        DELETE FROM operator_drafts;
        DELETE FROM thread_notes;
        DELETE FROM attachments;
        DELETE FROM messages;
        DELETE FROM threads;
        DELETE FROM outbox_attempts;
        DELETE FROM outbox_events;
        DELETE FROM outbox_items;
        DELETE FROM mock_provider_sent;
        DELETE FROM inbox_rules;
      `);
    });
    this.seedIfEmpty();
  }

  private getRawThreadRow(threadId: string) {
    const row = this.db
      .prepare("SELECT * FROM threads WHERE thread_id = ?")
      .get(threadId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new HttpError(404, "THREAD_NOT_FOUND", `Thread ${threadId} not found.`);
    }
    return row;
  }

  private assertThreadAccess(threadId: string, actorId: OperatorId): Record<string, unknown> {
    const row = this.getRawThreadRow(threadId);
    const mailboxOwner = row.mailbox_owner_id as OperatorId;
    if (actorId === mailboxOwner) return row;

    const sharedWith = JSON.parse(row.shared_with_json as string) as OperatorId[];
    const revoked = JSON.parse(row.revoked_operators_json as string) as OperatorId[];

    if (revoked.includes(actorId)) {
      throw new HttpError(
        403,
        "ACCESS_REVOKED",
        `${OPERATORS[actorId].name}’s access to this conversation was revoked by ${OPERATORS[mailboxOwner].name}.`
      );
    }
    if (!sharedWith.includes(actorId)) {
      throw new HttpError(
        403,
        "THREAD_NOT_SHARED",
        `This conversation is private to ${OPERATORS[mailboxOwner].name}.`
      );
    }
    return row;
  }

  private hydrateThread(row: Record<string, unknown>, actorId: OperatorId): ThreadItem {
    const threadId = row.thread_id as string;
    const mailboxOwnerId = row.mailbox_owner_id as OperatorId;
    const sharedWith = JSON.parse(row.shared_with_json as string) as OperatorId[];
    const revokedOperators = JSON.parse(row.revoked_operators_json as string) as OperatorId[];

    const msgRows = this.db
      .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY sent_at ASC")
      .all(threadId) as Array<Record<string, unknown>>;
    const messages: ThreadMessage[] = msgRows.map((m) => ({
      messageId: m.message_id as string,
      threadId: m.thread_id as string,
      senderName: m.sender_name as string,
      senderEmail: m.sender_email as string,
      isOutbound: Boolean(m.is_outbound),
      sentAt: m.sent_at as string,
      body: m.body as string
    }));

    const attRows = this.db
      .prepare("SELECT * FROM attachments WHERE thread_id = ?")
      .all(threadId) as Array<Record<string, unknown>>;
    const attachments: ThreadAttachment[] = attRows
      .filter((a) => actorId === mailboxOwnerId || a.scope === "shared_thread")
      .map((a) => ({
        attachmentId: a.attachment_id as string,
        threadId: a.thread_id as string,
        filename: a.filename as string,
        sizeLabel: a.size_label as string,
        mimeType: a.mime_type as string,
        scope: a.scope as "shared_thread" | "private_mailbox",
        summary: a.summary as string
      }));

    const noteRows = this.db
      .prepare("SELECT * FROM thread_notes WHERE thread_id = ? ORDER BY created_at ASC")
      .all(threadId) as Array<Record<string, unknown>>;
    const notes: InternalNote[] = noteRows.map((n) => {
      const aid = n.author_id as OperatorId;
      return {
        noteId: n.note_id as string,
        threadId: n.thread_id as string,
        authorId: aid,
        authorName: OPERATORS[aid]?.name ?? aid,
        body: n.body as string,
        source: n.source as "manual" | "converted_draft",
        createdAt: n.created_at as string
      };
    });

    const draftRows = this.db
      .prepare("SELECT * FROM operator_drafts WHERE thread_id = ?")
      .all(threadId) as Array<Record<string, unknown>>;
    const drafts: Partial<Record<OperatorId, OperatorDraft>> = {};
    const draftRevisions: Partial<Record<OperatorId, number>> = {};
    for (const d of draftRows) {
      const opId = d.operator_id as OperatorId;
      const rev = Number(d.draft_revision ?? 1);
      drafts[opId] = {
        threadId,
        operatorId: opId,
        body: d.body as string,
        draftRevision: rev,
        updatedAt: d.updated_at as string,
        savedOffline: Boolean(d.saved_offline)
      };
      draftRevisions[opId] = Math.max(draftRevisions[opId] ?? 0, rev);
    }

    const draftRevRows = this.db
      .prepare("SELECT operator_id, last_revision FROM operator_draft_revisions WHERE thread_id = ?")
      .all(threadId) as Array<{ operator_id: string; last_revision: number }>;
    for (const r of draftRevRows) {
      const opId = r.operator_id as OperatorId;
      draftRevisions[opId] = Math.max(draftRevisions[opId] ?? 0, Number(r.last_revision ?? 0));
    }

    const auditRows = this.db
      .prepare("SELECT * FROM handoff_audit WHERE thread_id = ? ORDER BY rowid DESC LIMIT 12")
      .all(threadId) as Array<Record<string, unknown>>;
    const auditTrail: HandoffAuditEvent[] = auditRows.map((e) => ({
      eventId: e.event_id as string,
      threadId: e.thread_id as string,
      actorId: e.actor_id as OperatorId,
      action: e.action as HandoffAuditEvent["action"],
      detail: e.detail as string,
      claimVersion: Number(e.claim_version),
      createdAt: e.created_at as string
    }));

    return {
      threadId,
      split: row.split as SplitId,
      originalSplit: row.original_split as SplitId,
      splitRevision: Number(row.split_revision),
      subject: row.subject as string,
      senderName: row.sender_name as string,
      senderEmail: row.sender_email as string,
      snippet: row.snippet as string,
      receivedAt: row.received_at as string,
      unread: Boolean(row.unread),
      reservationCode: (row.reservation_code as string | null) ?? null,
      propertyName: (row.property_name as string | null) ?? null,
      rfcHeaders: JSON.parse(row.rfc_headers_json as string) as Record<string, string>,
      messages,
      attachments,
      notes,
      share: {
        threadId,
        mailboxOwnerId,
        sharedWith,
        revokedOperators,
        ownerId: (row.owner_id as OperatorId | null) ?? null,
        claimVersion: Number(row.claim_version),
        claimedAt: (row.claimed_at as string | null) ?? null
      },
      drafts,
      draftRevisions,
      auditTrail
    };
  }

  private getAllThreadsForOperator(actorId: OperatorId): ThreadItem[] {
    const rows = this.db
      .prepare("SELECT * FROM threads ORDER BY received_at DESC")
      .all() as Array<Record<string, unknown>>;

    return rows
      .filter((row) => {
        const owner = row.mailbox_owner_id as OperatorId;
        if (actorId === owner) return true;
        const sharedWith = JSON.parse(row.shared_with_json as string) as OperatorId[];
        const revoked = JSON.parse(row.revoked_operators_json as string) as OperatorId[];
        return sharedWith.includes(actorId) && !revoked.includes(actorId);
      })
      .map((row) => this.hydrateThread(row, actorId));
  }

  getThreadForOperator(threadId: string, actorId: OperatorId): ThreadItem {
    const row = this.assertThreadAccess(threadId, actorId);
    return this.hydrateThread(row, actorId);
  }

  getAttachmentForOperator(
    attachmentId: string,
    actorId: OperatorId
  ): ThreadAttachment & { contentText: string } {
    const att = this.db
      .prepare("SELECT * FROM attachments WHERE attachment_id = ?")
      .get(attachmentId) as Record<string, unknown> | undefined;
    if (!att) {
      throw new HttpError(404, "ATTACHMENT_NOT_FOUND", `Attachment ${attachmentId} not found.`);
    }

    const threadId = att.thread_id as string;
    const threadRow = this.getRawThreadRow(threadId);
    const mailboxOwner = threadRow.mailbox_owner_id as OperatorId;

    if (att.scope === "private_mailbox" && actorId !== mailboxOwner) {
      throw new HttpError(
        403,
        "ATTACHMENT_FORBIDDEN",
        `Private mailbox attachment (${att.filename}) is restricted to ${OPERATORS[mailboxOwner].name}.`
      );
    }

    this.assertThreadAccess(threadId, actorId);

    return {
      attachmentId: att.attachment_id as string,
      threadId,
      filename: att.filename as string,
      sizeLabel: att.size_label as string,
      mimeType: att.mime_type as string,
      scope: att.scope as "shared_thread" | "private_mailbox",
      summary: att.summary as string,
      contentText: att.content_text as string
    };
  }

  // =========================================================================
  // MANUAL SPLIT MOVE (Increments monotonic split_revision for safe rule Undo)
  // =========================================================================

  moveThreadSplit(threadId: string, actorId: OperatorId, targetSplit: SplitId): ThreadItem {
    return this.withTx(() => {
      const row = this.assertThreadAccess(threadId, actorId);
      const prevSplit = row.split as SplitId;
      const nextRev = Number(row.split_revision) + 1;

      this.db
        .prepare("UPDATE threads SET split = ?, split_revision = ? WHERE thread_id = ?")
        .run(targetSplit, nextRev, threadId);

      this.db
        .prepare(
          "INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          makeId("aud"),
          threadId,
          actorId,
          "MANUAL_SPLIT_MOVE",
          `${OPERATORS[actorId].name} moved thread from ${prevSplit} to ${targetSplit} (split rev r${nextRev}).`,
          Number(row.claim_version),
          nowIso()
        );

      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });
  }

  // =========================================================================
  // WORKFLOW 1: SHARED HANDOFFS (Atomic CAS, Offline Drafts, Revocation)
  // =========================================================================

  shareThread(threadId: string, actorId: OperatorId, targetId: OperatorId): ThreadItem {
    return this.withTx(() => {
      const row = this.getRawThreadRow(threadId);
      const mailboxOwner = row.mailbox_owner_id as OperatorId;
      if (actorId !== mailboxOwner) {
        throw new HttpError(403, "ONLY_OWNER_CAN_SHARE", "Only the mailbox owner can manage thread access.");
      }

      const sharedWith = JSON.parse(row.shared_with_json as string) as OperatorId[];
      const revoked = JSON.parse(row.revoked_operators_json as string) as OperatorId[];
      const nextShared = sharedWith.includes(targetId) ? sharedWith : [...sharedWith, targetId];
      const nextRevoked = revoked.filter((id) => id !== targetId);
      const nextVer = Number(row.claim_version) + 1;

      this.db
        .prepare("UPDATE threads SET shared_with_json = ?, revoked_operators_json = ?, claim_version = ? WHERE thread_id = ?")
        .run(JSON.stringify(nextShared), JSON.stringify(nextRevoked), nextVer, threadId);

      this.db
        .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          makeId("aud"),
          threadId,
          actorId,
          revoked.includes(targetId) ? "RESTORED_ACCESS" : "SHARED",
          `${OPERATORS[actorId].name} granted ${OPERATORS[targetId].name} access to this conversation.`,
          nextVer,
          nowIso()
        );

      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });
  }

  revokeAccess(threadId: string, actorId: OperatorId, targetId: OperatorId): ThreadItem {
    return this.withTx(() => {
      const row = this.getRawThreadRow(threadId);
      const mailboxOwner = row.mailbox_owner_id as OperatorId;
      if (actorId !== mailboxOwner) {
        throw new HttpError(403, "ONLY_OWNER_CAN_REVOKE", "Only the mailbox owner can revoke teammate access.");
      }
      if (targetId === mailboxOwner) {
        throw new HttpError(400, "CANNOT_REVOKE_OWNER", "Cannot revoke the mailbox owner.");
      }

      const sharedWith = (JSON.parse(row.shared_with_json as string) as OperatorId[]).filter((id) => id !== targetId);
      const revoked = JSON.parse(row.revoked_operators_json as string) as OperatorId[];
      const nextRevoked = revoked.includes(targetId) ? revoked : [...revoked, targetId];
      const currentOwner = (row.owner_id as OperatorId | null) ?? null;
      const nextOwner = currentOwner === targetId ? null : currentOwner;
      const nextVer = Number(row.claim_version) + 1;

      this.db
        .prepare(
          "UPDATE threads SET shared_with_json = ?, revoked_operators_json = ?, owner_id = ?, claim_version = ? WHERE thread_id = ?"
        )
        .run(JSON.stringify(sharedWith), JSON.stringify(nextRevoked), nextOwner, nextVer, threadId);

      this.db
        .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          makeId("aud"),
          threadId,
          actorId,
          "REVOKED",
          `${OPERATORS[actorId].name} revoked ${OPERATORS[targetId].name}’s access to this thread and its attachments.`,
          nextVer,
          nowIso()
        );

      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });
  }

  claimOwnership(
    threadId: string,
    actorId: OperatorId,
    expectedClaimVersion?: number,
    assignTo?: OperatorId
  ): ThreadItem {
    return this.withTx(() => {
      const row = this.assertThreadAccess(threadId, actorId);
      const currentVer = Number(row.claim_version);
      const currentOwner = (row.owner_id as OperatorId | null) ?? null;
      const targetOwner = assignTo ?? actorId;

      this.assertThreadAccess(threadId, targetOwner);

      if (expectedClaimVersion !== undefined && expectedClaimVersion !== currentVer) {
        this.db
          .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("aud"),
            threadId,
            actorId,
            "CLAIM_CONFLICT",
            `Stale claim rejected (expected v${expectedClaimVersion}, live is v${currentVer}${currentOwner ? `, owned by ${OPERATORS[currentOwner].name}` : ""}).`,
            currentVer,
            nowIso()
          );
        throw new HttpError(
          409,
          "OWNERSHIP_CONFLICT",
          `Concurrent claim detected: ${currentOwner ? OPERATORS[currentOwner].name : "another update"} already updated this thread to v${currentVer}.`
        );
      }

      if (currentOwner && currentOwner !== targetOwner) {
        this.db
          .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("aud"),
            threadId,
            actorId,
            "CLAIM_CONFLICT",
            `Claim blocked — reply is currently owned by ${OPERATORS[currentOwner].name} (v${currentVer}).`,
            currentVer,
            nowIso()
          );
        throw new HttpError(
          409,
          "OWNERSHIP_CONFLICT",
          `Reply is already claimed by ${OPERATORS[currentOwner].name}. Use Take Over Ownership or convert your draft to an internal note.`
        );
      }

      const nextVer = currentVer + 1;
      const ts = nowIso();
      this.db
        .prepare("UPDATE threads SET owner_id = ?, claim_version = ?, claimed_at = ? WHERE thread_id = ?")
        .run(targetOwner, nextVer, ts, threadId);

      const detail =
        targetOwner === actorId
          ? `${OPERATORS[actorId].name} claimed the next reply (v${nextVer}).`
          : `${OPERATORS[actorId].name} assigned the next reply to ${OPERATORS[targetOwner].name} (v${nextVer}).`;

      this.db
        .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(makeId("aud"), threadId, actorId, "CLAIMED", detail, nextVer, ts);

      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });
  }

  takeOverOwnership(threadId: string, actorId: OperatorId): ThreadItem {
    return this.withTx(() => {
      const row = this.assertThreadAccess(threadId, actorId);
      const prevOwner = (row.owner_id as OperatorId | null) ?? null;
      const nextVer = Number(row.claim_version) + 1;
      const ts = nowIso();

      this.db
        .prepare("UPDATE threads SET owner_id = ?, claim_version = ?, claimed_at = ? WHERE thread_id = ?")
        .run(actorId, nextVer, ts, threadId);

      this.db
        .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          makeId("aud"),
          threadId,
          actorId,
          "TOOK_OVER",
          `${OPERATORS[actorId].name} explicitly took over reply ownership${prevOwner ? ` from ${OPERATORS[prevOwner].name}` : ""} (v${nextVer}).`,
          nextVer,
          ts
        );

      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });
  }

  addInternalNote(threadId: string, actorId: OperatorId, body: string): ThreadItem {
    const clean = body.trim();
    if (!clean) throw new HttpError(400, "EMPTY_NOTE", "Internal note cannot be empty.");

    return this.withTx(() => {
      this.assertThreadAccess(threadId, actorId);
      this.db
        .prepare("INSERT INTO thread_notes (note_id, thread_id, author_id, body, source, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(makeId("note"), threadId, actorId, clean, "manual", nowIso());
      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });
  }

  private getDraftRevision(threadId: string, operatorId: OperatorId): number {
    const revRow = this.db
      .prepare(
        "SELECT last_revision FROM operator_draft_revisions WHERE thread_id = ? AND operator_id = ?"
      )
      .get(threadId, operatorId) as { last_revision: number } | undefined;
    const draftRow = this.db
      .prepare("SELECT draft_revision FROM operator_drafts WHERE thread_id = ? AND operator_id = ?")
      .get(threadId, operatorId) as { draft_revision: number } | undefined;
    return Math.max(
      revRow ? Number(revRow.last_revision) : 0,
      draftRow ? Number(draftRow.draft_revision) : 0
    );
  }

  private bumpDraftRevision(
    threadId: string,
    operatorId: OperatorId,
    nextRevision: number,
    ts: string
  ): void {
    this.db
      .prepare(`
        INSERT INTO operator_draft_revisions (thread_id, operator_id, last_revision, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(thread_id, operator_id)
        DO UPDATE SET
          last_revision = CASE
            WHEN excluded.last_revision > operator_draft_revisions.last_revision
            THEN excluded.last_revision
            ELSE operator_draft_revisions.last_revision
          END,
          updated_at = excluded.updated_at
      `)
      .run(threadId, operatorId, nextRevision, ts);
  }

  saveOperatorDraft(
    threadId: string,
    actorId: OperatorId,
    body: string,
    savedOffline: boolean,
    expectedDraftRevision?: number
  ): { thread: ThreadItem; draftRevision: number } {
    return this.withTx(() => {
      this.assertThreadAccess(threadId, actorId);
      const existing = this.db
        .prepare("SELECT body, draft_revision, updated_at FROM operator_drafts WHERE thread_id = ? AND operator_id = ?")
        .get(threadId, actorId) as
        | { body: string; draft_revision: number; updated_at: string }
        | undefined;

      const currentRev = this.getDraftRevision(threadId, actorId);

      if (expectedDraftRevision !== undefined && expectedDraftRevision !== currentRev) {
        // Idempotent only if server currently holds an active draft with the exact same text
        if (existing && existing.body === body) {
          return {
            thread: this.hydrateThread(this.getRawThreadRow(threadId), actorId),
            draftRevision: currentRev
          };
        }
        throw new HttpError(
          409,
          "DRAFT_CONFLICT",
          existing
            ? `Another device updated this draft to v${currentRev} while your edit was based on v${expectedDraftRevision}. Both versions were preserved — choose which draft to keep.`
            : `Another device already cleared, sent, or converted this draft (now at v${currentRev}) while your edit was based on v${expectedDraftRevision}. Your local draft was preserved.`,
          {
            draftConflict: true,
            currentDraftRevision: currentRev,
            serverDraft: existing
              ? {
                  body: existing.body,
                  draftRevision: Number(existing.draft_revision),
                  updatedAt: existing.updated_at
                }
              : null
          }
        );
      }

      const ts = nowIso();
      const clean = body.trim();
      if (!clean) {
        if (!existing) {
          return {
            thread: this.hydrateThread(this.getRawThreadRow(threadId), actorId),
            draftRevision: currentRev
          };
        }
        const nextRev = currentRev + 1;
        this.db
          .prepare("DELETE FROM operator_drafts WHERE thread_id = ? AND operator_id = ?")
          .run(threadId, actorId);
        this.bumpDraftRevision(threadId, actorId, nextRev, ts);
        return {
          thread: this.hydrateThread(this.getRawThreadRow(threadId), actorId),
          draftRevision: nextRev
        };
      }

      const nextRev = currentRev + 1;
      this.db
        .prepare(`
          INSERT INTO operator_drafts (thread_id, operator_id, body, draft_revision, updated_at, saved_offline)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(thread_id, operator_id)
          DO UPDATE SET
            body = excluded.body,
            draft_revision = excluded.draft_revision,
            updated_at = excluded.updated_at,
            saved_offline = excluded.saved_offline
        `)
        .run(threadId, actorId, body, nextRev, ts, savedOffline ? 1 : 0);
      this.bumpDraftRevision(threadId, actorId, nextRev, ts);

      return {
        thread: this.hydrateThread(this.getRawThreadRow(threadId), actorId),
        draftRevision: nextRev
      };
    });
  }

  convertDraftToNote(
    threadId: string,
    actorId: OperatorId,
    fallbackBody?: string,
    expectedDraftRevision?: number
  ): ThreadItem {
    return this.withTx(() => {
      const row = this.assertThreadAccess(threadId, actorId);
      const draft = this.db
        .prepare("SELECT body, draft_revision, updated_at FROM operator_drafts WHERE thread_id = ? AND operator_id = ?")
        .get(threadId, actorId) as
        | { body: string; draft_revision: number; updated_at: string }
        | undefined;

      const currentDraftRev = this.getDraftRevision(threadId, actorId);

      if (expectedDraftRevision !== undefined && expectedDraftRevision !== currentDraftRev) {
        throw new HttpError(
          409,
          "DRAFT_CONFLICT",
          draft
            ? `Cannot convert stale draft (base v${expectedDraftRevision}): another device updated this draft to v${currentDraftRev}. Server draft preserved and no note created.`
            : `Cannot convert stale draft (base v${expectedDraftRevision}): another device already cleared, sent, or converted it (server is at v${currentDraftRev}). No note created.`,
          {
            draftConflict: true,
            currentDraftRevision: currentDraftRev,
            serverDraft: draft
              ? {
                  body: draft.body,
                  draftRevision: Number(draft.draft_revision),
                  updatedAt: draft.updated_at
                }
              : null
          }
        );
      }

      const textToConvert = (fallbackBody?.trim() || draft?.body?.trim() || "").trim();
      if (!textToConvert) {
        throw new HttpError(400, "NO_DRAFT", "No surviving draft to convert.");
      }

      const ts = nowIso();
      const nextDraftRev = currentDraftRev + 1;
      this.db
        .prepare("INSERT INTO thread_notes (note_id, thread_id, author_id, body, source, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(makeId("note"), threadId, actorId, textToConvert, "converted_draft", ts);
      this.db
        .prepare("DELETE FROM operator_drafts WHERE thread_id = ? AND operator_id = ?")
        .run(threadId, actorId);
      this.bumpDraftRevision(threadId, actorId, nextDraftRev, ts);

      this.db
        .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          makeId("aud"),
          threadId,
          actorId,
          "DRAFT_CONVERTED_TO_NOTE",
          `${OPERATORS[actorId].name} converted their offline draft into an internal handoff note to avoid double-replying.`,
          Number(row.claim_version),
          ts
        );

      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });
  }

  sendThreadReply(
    threadId: string,
    actorId: OperatorId,
    body: string,
    expectedDraftRevision?: number
  ): ThreadItem {
    const clean = body.trim();
    if (!clean) throw new HttpError(400, "EMPTY_REPLY", "Reply body cannot be empty.");

    let conflictErr: HttpError | null = null;
    const result = this.withTx(() => {
      const row = this.assertThreadAccess(threadId, actorId);
      const currentOwner = (row.owner_id as OperatorId | null) ?? null;
      const currentVer = Number(row.claim_version);

      const existingDraft = this.db
        .prepare("SELECT body, draft_revision, updated_at FROM operator_drafts WHERE thread_id = ? AND operator_id = ?")
        .get(threadId, actorId) as
        | { body: string; draft_revision: number; updated_at: string }
        | undefined;
      const currentDraftRev = this.getDraftRevision(threadId, actorId);
      const isDraftStale =
        expectedDraftRevision !== undefined &&
        expectedDraftRevision !== currentDraftRev &&
        (!existingDraft || existingDraft.body !== body);
      const serverDraftPayload = existingDraft
        ? {
            body: existingDraft.body,
            draftRevision: Number(existingDraft.draft_revision),
            updatedAt: existingDraft.updated_at
          }
        : null;

      if (currentOwner && currentOwner !== actorId) {
        // Record audit event ONLY — never overwrite operator_drafts, draft revisions, or outbound messages!
        this.db
          .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("aud"),
            threadId,
            actorId,
            "SEND_BLOCKED",
            `Blocked duplicate guest reply from ${OPERATORS[actorId].name} — owned by ${OPERATORS[currentOwner].name} (v${currentVer}). Server draft left unchanged (v${currentDraftRev}).`,
            currentVer,
            nowIso()
          );

        conflictErr = new HttpError(
          409,
          "OWNERSHIP_CONFLICT",
          isDraftStale
            ? existingDraft
              ? `Send blocked: ${OPERATORS[currentOwner].name} owns this reply, and another device also saved a newer draft (v${currentDraftRev}). Server draft was left unchanged.`
              : `Send blocked: ${OPERATORS[currentOwner].name} owns this reply, and another device already cleared or converted your earlier draft (now v${currentDraftRev}).`
            : `Send blocked: ${OPERATORS[currentOwner].name} owns this reply. Your local draft was preserved — convert it to an internal note or take over ownership first.`,
          isDraftStale
            ? {
                draftConflict: true,
                currentDraftRevision: currentDraftRev,
                serverDraft: serverDraftPayload
              }
            : undefined
        );
        return null;
      }

      if (isDraftStale) {
        this.db
          .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("aud"),
            threadId,
            actorId,
            "SEND_BLOCKED",
            `Blocked stale draft send (base v${expectedDraftRevision}, live draft revision is v${currentDraftRev}). Server draft and outbound messages left unchanged.`,
            currentVer,
            nowIso()
          );

        conflictErr = new HttpError(
          409,
          "DRAFT_CONFLICT",
          existingDraft
            ? `Cannot send stale draft (base v${expectedDraftRevision}): another device updated this draft to v${currentDraftRev}. Both versions were preserved.`
            : `Cannot send stale draft (base v${expectedDraftRevision}): another device already cleared, sent, or converted it (server is at v${currentDraftRev}).`,
          {
            draftConflict: true,
            currentDraftRevision: currentDraftRev,
            serverDraft: serverDraftPayload
          }
        );
        return null;
      }

      const ts = nowIso();
      const nextVer = currentVer + 1;
      const nextDraftRev = currentDraftRev + 1;
      this.db
        .prepare("INSERT INTO messages (message_id, thread_id, sender_name, sender_email, is_outbound, sent_at, body) VALUES (?, ?, ?, ?, 1, ?, ?)")
        .run(makeId("msg"), threadId, OPERATORS[actorId].name, OPERATORS[actorId].email, ts, clean);

      this.db
        .prepare("UPDATE threads SET owner_id = ?, claim_version = ?, claimed_at = ?, unread = 0 WHERE thread_id = ?")
        .run(actorId, nextVer, ts, threadId);

      this.db
        .prepare("DELETE FROM operator_drafts WHERE thread_id = ? AND operator_id = ?")
        .run(threadId, actorId);
      this.bumpDraftRevision(threadId, actorId, nextDraftRev, ts);

      this.db
        .prepare("INSERT INTO handoff_audit (event_id, thread_id, actor_id, action, detail, claim_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          makeId("aud"),
          threadId,
          actorId,
          "REPLIED",
          `${OPERATORS[actorId].name} sent the guest reply cleanly as thread owner (v${nextVer}).`,
          nextVer,
          ts
        );

      return this.hydrateThread(this.getRawThreadRow(threadId), actorId);
    });

    if (conflictErr) throw conflictErr;
    return result!;
  }

  // =========================================================================
  // WORKFLOW 2: RELIABLE OUTBOX (Immutable Attempts & Delivery-Version Safety)
  // =========================================================================

  private hydrateOutbox(): OutboxItem[] {
    const rows = this.db
      .prepare("SELECT * FROM outbox_items ORDER BY rowid ASC")
      .all() as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const outboxId = row.outbox_id as string;
      const evRows = this.db
        .prepare("SELECT * FROM outbox_events WHERE outbox_id = ? ORDER BY rowid ASC")
        .all(outboxId) as Array<Record<string, unknown>>;

      const attRows = this.db
        .prepare("SELECT * FROM outbox_attempts WHERE outbox_id = ? ORDER BY rowid ASC")
        .all(outboxId) as Array<Record<string, unknown>>;

      const events: OutboxEvent[] = evRows.map((e) => ({
        eventId: e.event_id as string,
        outboxId,
        eventType: e.event_type as string,
        detail: e.detail as string,
        deviceId: e.device_id as string,
        draftVersion: Number(e.draft_version),
        createdAt: e.created_at as string
      }));

      const attempts: OutboxAttempt[] = attRows.map((a) => ({
        attemptId: a.attempt_id as string,
        outboxId,
        submittedVersion: Number(a.submitted_version),
        submittedSubject: a.submitted_subject as string,
        submittedBody: a.submitted_body as string,
        idempotencyKey: a.idempotency_key as string,
        messageId: a.message_id as string,
        deviceId: a.device_id as string,
        outcome: a.outcome as OutboxAttempt["outcome"],
        createdAt: a.created_at as string
      }));

      return {
        outboxId,
        threadId: (row.thread_id as string | null) ?? null,
        toName: row.to_name as string,
        toEmail: row.to_email as string,
        subject: row.subject as string,
        body: row.body as string,
        scheduledFor: row.scheduled_for as string,
        status: row.status as OutboxItem["status"],
        idempotencyKey: row.idempotency_key as string,
        messageId: row.message_id as string,
        draftVersion: Number(row.draft_version),
        inFlightVersion:
          row.in_flight_version === null || row.in_flight_version === undefined
            ? null
            : Number(row.in_flight_version),
        deliveredVersion:
          row.delivered_version === null || row.delivered_version === undefined
            ? null
            : Number(row.delivered_version),
        deliveredBody: (row.delivered_body as string | null) ?? null,
        lastEditedDevice: row.last_edited_device as string,
        attemptCount: Number(row.attempt_count),
        lastError: (row.last_error as string | null) ?? null,
        updatedAt: row.updated_at as string,
        attempts,
        events
      };
    });
  }

  private getProviderSentLog(): ProviderSentRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mock_provider_sent ORDER BY rowid DESC")
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      providerMessageId: r.provider_message_id as string,
      idempotencyKey: r.idempotency_key as string,
      messageId: r.message_id as string,
      toEmail: r.to_email as string,
      subject: r.subject as string,
      body: r.body as string,
      draftVersion: Number(r.draft_version),
      acceptedAt: r.accepted_at as string
    }));
  }

  private getRawOutboxRow(outboxId: string): Record<string, unknown> {
    const row = this.db
      .prepare("SELECT * FROM outbox_items WHERE outbox_id = ?")
      .get(outboxId) as Record<string, unknown> | undefined;
    if (!row) throw new HttpError(404, "OUTBOX_NOT_FOUND", `Outbox item ${outboxId} not found.`);
    return row;
  }

  editOutboxFromDevice(
    outboxId: string,
    body: string,
    deviceId: string,
    expectedVersion?: number,
    scheduledFor?: string
  ): OutboxItem {
    const clean = body.trim();
    if (!clean) throw new HttpError(400, "EMPTY_BODY", "Scheduled message body cannot be empty.");

    let conflictErr: HttpError | null = null;
    const item = this.withTx(() => {
      const row = this.getRawOutboxRow(outboxId);
      const status = row.status as OutboxItem["status"];
      const currentVer = Number(row.draft_version);
      const inFlightVer =
        row.in_flight_version === null || row.in_flight_version === undefined
          ? null
          : Number(row.in_flight_version);

      if (status === "SENT") {
        throw new HttpError(409, "ALREADY_SENT", "Cannot edit a message that was already delivered.");
      }

      // Bug 2 fix: Block in-place edits while a submitted version is awaiting delivery confirmation!
      if (status === "SENDING" || status === "CHECKING_DELIVERY" || status === "NEEDS_REVIEW" || inFlightVer !== null) {
        const lockedVer = inFlightVer ?? currentVer;
        const msg = `Cannot edit in place while v${lockedVer} delivery is unresolved (${status}). Reconcile v${lockedVer} first so v${lockedVer + 1} is never falsely marked sent.`;
        this.db
          .prepare(
            "INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
          )
          .run(
            makeId("oevt"),
            outboxId,
            "EDIT_BLOCKED_DELIVERY_UNRESOLVED",
            `Blocked edit from ${deviceId}: ${msg}`,
            deviceId,
            lockedVer,
            nowIso()
          );
        conflictErr = new HttpError(409, "DELIVERY_IN_PROGRESS", msg);
        return null;
      }

      if (expectedVersion !== undefined && expectedVersion !== currentVer) {
        throw new HttpError(
          409,
          "STALE_DRAFT_VERSION",
          `Outbox draft is already at v${currentVer} (edited on ${row.last_edited_device}); refresh before editing.`
        );
      }

      const nextVer = currentVer + 1;
      const ts = nowIso();
      const nextSched = scheduledFor?.trim() || (row.scheduled_for as string);

      this.db
        .prepare(
          "UPDATE outbox_items SET body = ?, scheduled_for = ?, draft_version = ?, last_edited_device = ?, updated_at = ? WHERE outbox_id = ?"
        )
        .run(clean, nextSched, nextVer, deviceId, ts, outboxId);

      this.db
        .prepare(
          "INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          makeId("oevt"),
          outboxId,
          "EDITED_ON_DEVICE",
          `Updated scheduled draft to v${nextVer} from ${deviceId} (stale v${currentVer} timers superseded).`,
          deviceId,
          nextVer,
          ts
        );

      return this.hydrateOutbox().find((o) => o.outboxId === outboxId)!;
    });
    if (conflictErr) throw conflictErr;
    return item!;
  }

  dispatchOutbox(
    outboxId: string,
    faultMode: OutboxFaultMode,
    deviceId = "MacBook Pro (Maya)",
    expectedVersion?: number
  ): OutboxItem {
    return this.withTx(() => {
      const row = this.getRawOutboxRow(outboxId);
      const status = row.status as OutboxItem["status"];
      const currentVer = Number(row.draft_version);

      if (status === "SENT") {
        return this.hydrateOutbox().find((o) => o.outboxId === outboxId)!;
      }
      if (expectedVersion !== undefined && expectedVersion !== currentVer) {
        this.db
          .prepare(
            "INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
          )
          .run(
            makeId("oevt"),
            outboxId,
            "STALE_SEND_REJECTED",
            `Blocked stale v${expectedVersion} dispatch from ${deviceId} — durable queue holds v${currentVer} from ${row.last_edited_device}.`,
            deviceId,
            currentVer,
            nowIso()
          );
        throw new HttpError(
          409,
          "STALE_DRAFT_VERSION",
          `Stale v${expectedVersion} send blocked: ${row.last_edited_device} updated this scheduled message to v${currentVer}.`
        );
      }

      const ts = nowIso();
      const attempts = Number(row.attempt_count) + 1;
      const idemKey = row.idempotency_key as string;
      const msgId = row.message_id as string;
      const submittedSubject = row.subject as string;
      const submittedBody = row.body as string;

      const insertAttempt = this.db.prepare(`
        INSERT INTO outbox_attempts (
          attempt_id, outbox_id, submitted_version, submitted_subject, submitted_body,
          idempotency_key, message_id, device_id, outcome, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      if (faultMode === "clean") {
        // Provider enforces UNIQUE(idempotency_key), so even a retry never overwrites or duplicates!
        this.db
          .prepare(`
            INSERT OR IGNORE INTO mock_provider_sent (
              provider_message_id, idempotency_key, message_id, to_email, subject, body, draft_version, accepted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(makeId("pmsg"), idemKey, msgId, row.to_email as string, submittedSubject, submittedBody, currentVer, ts);

        const actualDelivered = this.db
          .prepare("SELECT draft_version, body FROM mock_provider_sent WHERE idempotency_key = ?")
          .get(idemKey) as { draft_version: number; body: string };

        insertAttempt.run(
          makeId("attm"),
          outboxId,
          currentVer,
          submittedSubject,
          submittedBody,
          idemKey,
          msgId,
          deviceId,
          "ACCEPTED_ACKED",
          ts
        );

        this.db
          .prepare(
            "UPDATE outbox_items SET status = 'SENT', in_flight_version = NULL, delivered_version = ?, delivered_body = ?, attempt_count = ?, last_error = NULL, updated_at = ? WHERE outbox_id = ?"
          )
          .run(actualDelivered.draft_version, actualDelivered.body, attempts, ts, outboxId);

        this.db
          .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("oevt"),
            outboxId,
            "SENT_CONFIRMED",
            `Provider accepted & acknowledged immutable v${actualDelivered.draft_version} (${msgId}) — 1 single copy delivered.`,
            deviceId,
            actualDelivered.draft_version,
            ts
          );
      } else if (faultMode === "drop_ack_after_accept") {
        // Mock provider ACCEPTS and persists immutable v1, then connection drops before ACK!
        this.db
          .prepare(`
            INSERT OR IGNORE INTO mock_provider_sent (
              provider_message_id, idempotency_key, message_id, to_email, subject, body, draft_version, accepted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(makeId("pmsg"), idemKey, msgId, row.to_email as string, submittedSubject, submittedBody, currentVer, ts);

        insertAttempt.run(
          makeId("attm"),
          outboxId,
          currentVer,
          submittedSubject,
          submittedBody,
          idemKey,
          msgId,
          deviceId,
          "DROPPED_PRE_ACK",
          ts
        );

        const errMsg = `Connection dropped after provider accepted immutable v${currentVer} — ACK never reached Tatem. Edits locked until delivery resolves.`;
        this.db
          .prepare(
            "UPDATE outbox_items SET status = 'CHECKING_DELIVERY', in_flight_version = ?, attempt_count = ?, last_error = ?, updated_at = ? WHERE outbox_id = ?"
          )
          .run(currentVer, attempts, errMsg, ts, outboxId);

        this.db
          .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("oevt"),
            outboxId,
            "DISPATCH_ATTEMPT",
            `Submitted immutable v${currentVer} with Message-ID ${msgId} (idempotency key ${idemKey}).`,
            deviceId,
            currentVer,
            ts
          );
        this.db
          .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("oevt"),
            outboxId,
            "CONNECTION_DROPPED_PRE_ACK",
            `Network dropped before ACK for v${currentVer}. Persisted in CHECKING_DELIVERY (edits locked, no blind resend).`,
            deviceId,
            currentVer,
            ts
          );
      } else {
        insertAttempt.run(
          makeId("attm"),
          outboxId,
          currentVer,
          submittedSubject,
          submittedBody,
          idemKey,
          msgId,
          deviceId,
          "TIMED_OUT_UNCERTAIN",
          ts
        );

        const errMsg = `Provider request timed out for v${currentVer} — delivery cannot be confirmed. Edits locked until resolved.`;
        this.db
          .prepare(
            "UPDATE outbox_items SET status = 'CHECKING_DELIVERY', in_flight_version = ?, attempt_count = ?, last_error = ?, updated_at = ? WHERE outbox_id = ?"
          )
          .run(currentVer, attempts, errMsg, ts, outboxId);

        this.db
          .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("oevt"),
            outboxId,
            "PROVIDER_TIMEOUT_UNCERTAIN",
            `Socket timed out before response for v${currentVer}. Marked CHECKING_DELIVERY for durable reconciliation.`,
            deviceId,
            currentVer,
            ts
          );
      }

      return this.hydrateOutbox().find((o) => o.outboxId === outboxId)!;
    });
  }

  restartAndReconcileOutbox(outboxId: string, providerReachable = true): OutboxItem {
    return this.withTx(() => {
      const row = this.getRawOutboxRow(outboxId);
      const submittedVer =
        row.in_flight_version !== null && row.in_flight_version !== undefined
          ? Number(row.in_flight_version)
          : Number(row.draft_version);
      const idemKey = row.idempotency_key as string;
      const msgId = row.message_id as string;
      const ts = nowIso();

      this.db
        .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          makeId("oevt"),
          outboxId,
          "APP_RESTART_RECOVERY",
          `Re-loaded durable SQLite outbox after restart; checking provider Sent history for submitted v${submittedVer} (${msgId}).`,
          "Sync Engine (Local SQLite)",
          submittedVer,
          ts
        );

      if (!providerReachable) {
        const errMsg = `Provider Sent history unreachable — v${submittedVer} held safely in Needs review (no blind resend).`;
        this.db
          .prepare("UPDATE outbox_items SET status = 'NEEDS_REVIEW', last_error = ?, updated_at = ? WHERE outbox_id = ?")
          .run(errMsg, ts, outboxId);

        this.db
          .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("oevt"),
            outboxId,
            "HELD_FOR_REVIEW",
            errMsg,
            "Sync Engine (Local SQLite)",
            submittedVer,
            ts
          );
        return this.hydrateOutbox().find((o) => o.outboxId === outboxId)!;
      }

      const existing = this.db
        .prepare("SELECT * FROM mock_provider_sent WHERE idempotency_key = ? OR message_id = ?")
        .get(idemKey, msgId) as Record<string, unknown> | undefined;

      if (existing) {
        const confirmedVersion = Number(existing.draft_version);
        const confirmedBody = existing.body as string;

        // Strictly confirm ONLY the immutable version actually stored in provider ledger!
        this.db
          .prepare(
            "UPDATE outbox_items SET status = 'SENT', in_flight_version = NULL, delivered_version = ?, delivered_body = ?, last_error = NULL, updated_at = ? WHERE outbox_id = ?"
          )
          .run(confirmedVersion, confirmedBody, ts, outboxId);

        this.db
          .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("oevt"),
            outboxId,
            "RECONCILED_SENT_EXACTLY_ONCE",
            `Confirmed ${existing.provider_message_id} in provider Sent history for immutable v${confirmedVersion} (${msgId}) — 1 single delivered copy (0 duplicates).`,
            "Sync Engine (Local SQLite)",
            confirmedVersion,
            ts
          );
      } else {
        const errMsg = `Submitted v${submittedVer} not found in provider Sent history — held safely in Needs review until explicit idempotent retry.`;
        this.db
          .prepare("UPDATE outbox_items SET status = 'NEEDS_REVIEW', last_error = ?, updated_at = ? WHERE outbox_id = ?")
          .run(errMsg, ts, outboxId);

        this.db
          .prepare("INSERT INTO outbox_events (event_id, outbox_id, event_type, detail, device_id, draft_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(
            makeId("oevt"),
            outboxId,
            "HELD_FOR_REVIEW",
            errMsg,
            "Sync Engine (Local SQLite)",
            submittedVer,
            ts
          );
      }

      return this.hydrateOutbox().find((o) => o.outboxId === outboxId)!;
    });
  }

  confirmManualRetryOutbox(outboxId: string): OutboxItem {
    return this.dispatchOutbox(outboxId, "clean", "Manual Review Retry (Idempotent)");
  }

  // =========================================================================
  // WORKFLOW 3: INBOX RULES WITH REVIEWED PLAN HASH & REVISION-AWARE UNDO
  // =========================================================================

  private checkedRule(text: string, supplied?: CompiledRuleAst): CompiledRuleAst {
    const compiled = compilePlainEnglishRule(text);
    if (supplied && !isDeepStrictEqual(supplied, compiled)) {
      throw new HttpError(409, "STALE_RULE_PREVIEW", "The instruction changed. Preview the rule again.");
    }
    return compiled;
  }

  previewInboxRule(plainEnglish: string, customAst?: CompiledRuleAst, actor: OperatorId = "maya"): RulePreviewResult {
    const ast = this.checkedRule(plainEnglish, customAst);
    const threads = this.getAllThreadsForOperator(actor);
    return evaluateRulePreview(threads, ast);
  }

  applyInboxRule(
    plainEnglish: string,
    expectedPlanHash?: string,
    customAst?: CompiledRuleAst,
    actor: OperatorId = "maya"
  ): {
    rule: SavedInboxRule;
    preview: RulePreviewResult;
  } {
    if (!expectedPlanHash || !expectedPlanHash.trim()) {
      throw new HttpError(
        409,
        "STALE_RULE_PREVIEW",
        "A fresh preview planHash is required before applying an inbox rule."
      );
    }

    return this.withTx(() => {
      const ast = this.checkedRule(plainEnglish, customAst);
      const threads = this.getAllThreadsForOperator(actor);
      const preview = evaluateRulePreview(threads, ast);

      // Bug 3 fix: Verify Apply strictly matches the reviewed rule AND current mailbox state!
      if (preview.planHash !== expectedPlanHash) {
        throw new HttpError(
          409,
          "STALE_RULE_PREVIEW",
          `Preview plan is stale (reviewed ${expectedPlanHash}, live mailbox plan is ${preview.planHash}). Run Preview Impact again before applying.`
        );
      }

      const moves: RecordedRuleMove[] = [];
      const updateSplit = this.db.prepare(
        "UPDATE threads SET split = ?, split_revision = ? WHERE thread_id = ?"
      );

      for (const m of preview.movedThreads) {
        const nextSplitRev = m.fromSplitRevision + 1;
        updateSplit.run(m.toSplit, nextSplitRev, m.threadId);
        moves.push({
          threadId: m.threadId,
          subject: m.subject,
          previousSplit: m.fromSplit,
          resultingSplit: m.toSplit,
          postMoveRevision: nextSplitRev
        });
      }

      const maxRevRow = this.db
        .prepare("SELECT COALESCE(MAX(revision), 0) AS max_rev FROM inbox_rules")
        .get() as { max_rev: number };
      const nextRev = Number(maxRevRow.max_rev) + 1;
      const ruleId = makeId("rule");
      const ts = nowIso();

      this.db
        .prepare(`
          INSERT INTO inbox_rules (
            rule_id, revision, ast_json, moves_json, moved_count, protected_count, applied_at, undone_at, restored_count, skipped_count, legacy_unsafe_undo
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0)
        `)
        .run(
          ruleId,
          nextRev,
          JSON.stringify(ast),
          JSON.stringify(moves),
          moves.length,
          preview.protectedThreads.length,
          ts
        );

      const rule: SavedInboxRule = {
        ruleId,
        revision: nextRev,
        ast,
        moves,
        movedCount: moves.length,
        protectedCount: preview.protectedThreads.length,
        appliedAt: ts,
        undoneAt: null,
        restoredCount: null,
        skippedCount: null,
        legacyUnsafeUndo: false
      };

      return { rule, preview };
    });
  }

  undoLastInboxRule(actor: OperatorId = "maya"): RuleUndoResult {
    return this.withTx(() => {
      const row = this.db
        .prepare("SELECT * FROM inbox_rules WHERE undone_at IS NULL ORDER BY revision DESC LIMIT 1")
        .get() as Record<string, unknown> | undefined;

      if (!row) {
        throw new HttpError(400, "NOTHING_TO_UNDO", "No applied inbox rule to undo.");
      }

      if (Boolean(row.legacy_unsafe_undo)) {
        throw new HttpError(
          409,
          "LEGACY_RULE_UNDO_UNSAFE",
          `Legacy rule v${Number(row.revision)} was applied before split-revision tracking existed, so automatic Undo is disabled to avoid overwriting later changes.`
        );
      }

      const moves = JSON.parse(row.moves_json as string) as RecordedRuleMove[];
      const visible = new Set(this.getAllThreadsForOperator(actor).map(thread => thread.threadId));
      if (moves.some(move => !visible.has(move.threadId))) {
        throw new HttpError(403, "RULE_ACCESS_REQUIRED", "Undo requires access to all affected conversations.");
      }
      const restoredThreadIds: string[] = [];
      const skippedThreadIds: string[] = [];

      const getThread = this.db.prepare("SELECT split, split_revision FROM threads WHERE thread_id = ?");
      const restoreStmt = this.db.prepare(
        "UPDATE threads SET split = ?, split_revision = ? WHERE thread_id = ?"
      );

      for (const move of moves) {
        const live = getThread.get(move.threadId) as
          | { split: SplitId; split_revision: number }
          | undefined;
        if (!live || move.postMoveRevision < 0) {
          skippedThreadIds.push(move.threadId);
          continue;
        }
        if (
          Number(live.split_revision) === move.postMoveRevision &&
          live.split === move.resultingSplit
        ) {
          restoreStmt.run(move.previousSplit, Number(live.split_revision) + 1, move.threadId);
          restoredThreadIds.push(move.threadId);
        } else {
          skippedThreadIds.push(move.threadId);
        }
      }

      const ts = nowIso();
      this.db
        .prepare(
          "UPDATE inbox_rules SET undone_at = ?, restored_count = ?, skipped_count = ? WHERE rule_id = ?"
        )
        .run(ts, restoredThreadIds.length, skippedThreadIds.length, row.rule_id as string);

      const revision = Number(row.revision);
      const undone: SavedInboxRule = {
        ruleId: row.rule_id as string,
        revision,
        ast: JSON.parse(row.ast_json as string) as CompiledRuleAst,
        moves,
        movedCount: Number(row.moved_count),
        protectedCount: Number(row.protected_count),
        appliedAt: row.applied_at as string,
        undoneAt: ts,
        restoredCount: restoredThreadIds.length,
        skippedCount: skippedThreadIds.length,
        legacyUnsafeUndo: false
      };

      const message =
        skippedThreadIds.length > 0
          ? `Undid rule v${revision}: restored ${restoredThreadIds.length} thread(s), skipped ${skippedThreadIds.length} thread(s) with later split changes.`
          : `Undid rule v${revision}: restored ${restoredThreadIds.length} thread(s) (0 skipped).`;

      return {
        undone,
        restoredCount: restoredThreadIds.length,
        skippedCount: skippedThreadIds.length,
        restoredThreadIds,
        skippedThreadIds,
        message
      };
    });
  }

  private getSavedRules(): SavedInboxRule[] {
    const rows = this.db
      .prepare("SELECT * FROM inbox_rules ORDER BY revision DESC")
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      ruleId: r.rule_id as string,
      revision: Number(r.revision),
      ast: JSON.parse(r.ast_json as string) as CompiledRuleAst,
      moves: JSON.parse(r.moves_json as string) as RecordedRuleMove[],
      movedCount: Number(r.moved_count),
      protectedCount: Number(r.protected_count),
      appliedAt: r.applied_at as string,
      undoneAt: (r.undone_at as string | null) ?? null,
      restoredCount: r.restored_count === null || r.restored_count === undefined ? null : Number(r.restored_count),
      skippedCount: r.skipped_count === null || r.skipped_count === undefined ? null : Number(r.skipped_count),
      legacyUnsafeUndo: Boolean(r.legacy_unsafe_undo)
    }));
  }

  getWorkspaceState(actorId: OperatorId): WorkspaceStateResponse {
    const threads = this.getAllThreadsForOperator(actorId);
    const outbox = this.hydrateOutbox();
    const providerSentLog = this.getProviderSentLog();
    const rules = this.getSavedRules();
    const visible = new Set(threads.map(thread => thread.threadId));
    const savedRules = rules.filter(rule => rule.moves.every(move => visible.has(move.threadId)));
    const activeRules = savedRules.filter((r) => r.undoneAt === null);
    const latestActive = rules.find(r => !r.undoneAt);

    return {
      workspaceId: this.workspaceId,
      schemaVersion: this.getSchemaVersion(),
      activeOperator: actorId,
      operators: OPERATORS,
      threads,
      privateMailboxAttachmentId: "att_private_comp",
      privateMailboxAttachmentName: "maya-q3-comp-plan.pdf",
      outbox,
      providerSentLog,
      savedRules,
      canUndoRule: Boolean(latestActive && savedRules.includes(latestActive) && !latestActive.legacyUnsafeUndo),
      stats: {
        importantCount: threads.filter((t) => t.split === "important").length,
        teamCount: threads.filter((t) => t.split === "team").length,
        financeCount: threads.filter((t) => t.split === "finance").length,
        pendingOutboxCount: outbox.filter((o) => o.status !== "SENT" && o.status !== "CANCELLED").length,
        activeRulesCount: activeRules.length
      }
    };
  }
}
