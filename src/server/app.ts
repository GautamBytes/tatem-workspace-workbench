import { UnsupportedRule } from "./rulesEngine.js";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import type { CompiledRuleAst, OperatorId, OutboxFaultMode, SplitId } from "../shared/types.js";
import { HttpError, WorkbenchStore } from "./db.js";

function parseOperator(req: express.Request): OperatorId {
  const raw = String(req.header("x-tatem-operator") ?? req.query.operator ?? "maya")
    .trim()
    .toLowerCase();
  return raw === "devon" ? "devon" : "maya";
}

function parseSplit(raw: unknown): SplitId {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "important" || s === "team" || s === "finance") return s;
  throw new HttpError(400, "INVALID_SPLIT", `Invalid split: ${String(raw)}`);
}

function handleError(res: express.Response, err: unknown): void {
  if (err instanceof UnsupportedRule) {
    res.status(422).json({error: err.message, code:"UNSUPPORTED_RULE"});
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({
      error: err.message,
      code: err.code,
      ...(err.details ?? {})
    });
    return;
  }
  const msg = err instanceof Error ? err.message : "Unexpected server error";
  res.status(500).json({ error: msg, code: "INTERNAL_ERROR" });
}

export function createApp(store: WorkbenchStore, staticClientDir?: string): express.Express {
  const app = express();
  app.use(express.json({ limit: "256kb" }));

  app.get("/api/state", (req, res) => {
    try {
      const actor = parseOperator(req);
      res.json(store.getWorkspaceState(actor));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/reset", (req, res) => {
    try {
      const actor = parseOperator(req);
      store.resetDemo();
      res.json({
        message: "Synthetic workspace state restored.",
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // =========================================================================
  // 1. Shared Handoffs, Manual Split Move & Attachment ACL endpoints
  // =========================================================================

  app.get("/api/threads/:threadId", (req, res) => {
    try {
      const actor = parseOperator(req);
      const thread = store.getThreadForOperator(req.params.threadId, actor);
      res.json({ thread });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/move", (req, res) => {
    try {
      const actor = parseOperator(req);
      const targetSplit = parseSplit(req.body?.targetSplit);
      const thread = store.moveThreadSplit(req.params.threadId, actor, targetSplit);
      res.json({
        message: `Moved thread to ${targetSplit} (split rev r${thread.splitRevision}).`,
        thread,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get("/api/attachments/:attachmentId", (req, res) => {
    try {
      const actor = parseOperator(req);
      const attachment = store.getAttachmentForOperator(req.params.attachmentId, actor);
      res.json({ attachment });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/share", (req, res) => {
    try {
      const actor = parseOperator(req);
      const targetId = req.body?.targetOperatorId === "maya" ? "maya" : "devon";
      store.shareThread(req.params.threadId, actor, targetId);
      res.json({
        message: `Access updated for ${targetId}.`,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/revoke", (req, res) => {
    try {
      const actor = parseOperator(req);
      const targetId = req.body?.targetOperatorId === "maya" ? "maya" : "devon";
      store.revokeAccess(req.params.threadId, actor, targetId);
      res.json({
        message: `Revoked ${targetId}’s access to this thread and its attachments.`,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/claim", (req, res) => {
    try {
      const actor = parseOperator(req);
      const expectedClaimVersion =
        typeof req.body?.expectedClaimVersion === "number"
          ? req.body.expectedClaimVersion
          : undefined;
      const assignTo =
        req.body?.assignTo === "maya" || req.body?.assignTo === "devon"
          ? (req.body.assignTo as OperatorId)
          : undefined;
      store.claimOwnership(req.params.threadId, actor, expectedClaimVersion, assignTo);
      res.json({
        message: "Reply ownership updated.",
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/takeover", (req, res) => {
    try {
      const actor = parseOperator(req);
      store.takeOverOwnership(req.params.threadId, actor);
      res.json({
        message: "Ownership transferred cleanly.",
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/notes", (req, res) => {
    try {
      const actor = parseOperator(req);
      store.addInternalNote(req.params.threadId, actor, String(req.body?.body ?? ""));
      res.json({
        message: "Internal note added.",
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/draft", (req, res) => {
    try {
      const actor = parseOperator(req);
      const expectedDraftRevision =
        typeof req.body?.expectedDraftRevision === "number"
          ? req.body.expectedDraftRevision
          : undefined;
      const saved = store.saveOperatorDraft(
        req.params.threadId,
        actor,
        String(req.body?.body ?? ""),
        Boolean(req.body?.savedOffline),
        expectedDraftRevision
      );
      res.json({
        message: "Local draft saved.",
        draftRevision: saved.draftRevision,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/draft/convert-to-note", (req, res) => {
    try {
      const actor = parseOperator(req);
      const fallbackBody = typeof req.body?.body === "string" ? req.body.body : undefined;
      const expectedDraftRevision =
        typeof req.body?.expectedDraftRevision === "number"
          ? req.body.expectedDraftRevision
          : undefined;
      store.convertDraftToNote(req.params.threadId, actor, fallbackBody, expectedDraftRevision);
      res.json({
        message: "Draft converted into an internal handoff note.",
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/threads/:threadId/reply", (req, res) => {
    try {
      const actor = parseOperator(req);
      const expectedDraftRevision =
        typeof req.body?.expectedDraftRevision === "number"
          ? req.body.expectedDraftRevision
          : undefined;
      store.sendThreadReply(
        req.params.threadId,
        actor,
        String(req.body?.body ?? ""),
        expectedDraftRevision
      );
      res.json({
        message: "Reply sent cleanly.",
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // =========================================================================
  // 2. Reliable Outbox endpoints
  // =========================================================================

  app.post("/api/outbox/:outboxId/edit", (req, res) => {
    try {
      const actor = parseOperator(req);
      const body = String(req.body?.body ?? "");
      const deviceId = String(req.body?.deviceId ?? "iPhone 16 Pro (Device 2)");
      const expectedVersion =
        typeof req.body?.expectedVersion === "number" ? req.body.expectedVersion : undefined;
      const scheduledFor =
        typeof req.body?.scheduledFor === "string" ? req.body.scheduledFor : undefined;

      const item = store.editOutboxFromDevice(
        req.params.outboxId,
        body,
        deviceId,
        expectedVersion,
        scheduledFor
      );
      res.json({
        message: `Updated scheduled draft to v${item.draftVersion} from ${deviceId}.`,
        item,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/outbox/:outboxId/dispatch", (req, res) => {
    try {
      const actor = parseOperator(req);
      const rawFault = String(req.body?.faultMode ?? "clean");
      const faultMode: OutboxFaultMode =
        rawFault === "drop_ack_after_accept" || rawFault === "uncertain_timeout"
          ? rawFault
          : "clean";
      const deviceId = String(req.body?.deviceId ?? "MacBook Pro (Maya)");
      const expectedVersion =
        typeof req.body?.expectedVersion === "number" ? req.body.expectedVersion : undefined;

      const item = store.dispatchOutbox(req.params.outboxId, faultMode, deviceId, expectedVersion);
      res.json({
        message:
          item.status === "SENT"
            ? `Delivered immutable v${item.deliveredVersion ?? item.draftVersion} cleanly (1 copy).`
            : `Network fault injected for v${item.inFlightVersion ?? item.draftVersion} — persisted in Checking delivery (edits locked).`,
        item,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/outbox/:outboxId/reconcile", (req, res) => {
    try {
      const actor = parseOperator(req);
      const providerReachable = req.body?.providerReachable !== false;
      const item = store.restartAndReconcileOutbox(req.params.outboxId, providerReachable);
      res.json({
        message:
          item.status === "SENT"
            ? `Reconciled from provider Sent history — immutable v${item.deliveredVersion} confirmed delivered (1 single copy).`
            : "Delivery unconfirmed — held safely in Needs review (no blind duplicate resend).",
        item,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/outbox/:outboxId/retry", (req, res) => {
    try {
      const actor = parseOperator(req);
      const item = store.confirmManualRetryOutbox(req.params.outboxId);
      res.json({
        message: `Manual idempotent retry delivered immutable v${item.deliveredVersion} cleanly (1 single copy).`,
        item,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // =========================================================================
  // 3. Inbox Rules with Reviewed Plan Verification & Revision-Aware Undo
  // =========================================================================

  app.post("/api/rules/preview", (req, res) => {
    try {
      const plainEnglish = String(req.body?.plainEnglish ?? "");
      const customAst = req.body?.ast as CompiledRuleAst | undefined;
      const preview = store.previewInboxRule(plainEnglish, customAst, parseOperator(req));
      res.json({ preview });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/rules/apply", (req, res) => {
    try {
      const actor = parseOperator(req);
      const plainEnglish = String(req.body?.plainEnglish ?? "");
      const expectedPlanHash =
        typeof req.body?.expectedPlanHash === "string" ? req.body.expectedPlanHash : undefined;
      const customAst = req.body?.ast as CompiledRuleAst | undefined;
      const result = store.applyInboxRule(plainEnglish, expectedPlanHash, customAst, actor);
      res.json({
        message: `Applied rule v${result.rule.revision}: moved ${result.rule.movedCount} thread(s), protected ${result.rule.protectedCount}.`,
        ...result,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/rules/undo", (req, res) => {
    try {
      const actor = parseOperator(req);
      const result = store.undoLastInboxRule(actor);
      res.json({
        ...result,
        state: store.getWorkspaceState(actor)
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  if (staticClientDir && fs.existsSync(staticClientDir)) {
    app.use(express.static(staticClientDir));
    app.get("/{*splat}", (_req, res) => {
      res.sendFile(path.join(staticClientDir, "index.html"));
    });
  }

  return app;
}
