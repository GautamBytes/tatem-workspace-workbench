import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { WorkbenchStore } from "../src/server/db.js";

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tatem-wb-test-"));
  return path.join(dir, "workbench.sqlite3");
}

function cleanupDb(dbPath: string): void {
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
}

async function startTestServer(store: WorkbenchStore): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = createApp(store);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind ephemeral port");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

async function apiJson(
  baseUrl: string,
  endpoint: string,
  operator: "maya" | "devon",
  options: RequestInit = {}
): Promise<{ status: number; data: Record<string, any> }> {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    ...options,
    headers: {
      "x-tatem-operator": operator,
      ...(options.body ? { "content-type": "application/json" } : {})
    }
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, data };
}

describe("Tatem Workspace Workbench — Integration, Concurrency, ACL & Bug Regression Suite", () => {
  const cleanupList: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupList.length > 0) {
      const fn = cleanupList.pop();
      if (fn) await fn();
    }
  });

  it("1. Shared Handoffs: enforces atomic claimVersion CAS on concurrent ownership claims (409 OWNERSHIP_CONFLICT)", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    const mayaClaim = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/claim", "maya", {
      method: "POST",
      body: JSON.stringify({ expectedClaimVersion: 1 })
    });
    expect(mayaClaim.status).toBe(200);

    const devonClaim = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/claim", "devon", {
      method: "POST",
      body: JSON.stringify({ expectedClaimVersion: 1 })
    });
    expect(devonClaim.status).toBe(409);
    expect(devonClaim.data.code).toBe("OWNERSHIP_CONFLICT");
  });

  it("2. Shared Handoffs (Bug 1 regression): converts browser-persisted unsynced offline draft cleanly even if never pre-saved on server, while enforcing 409 send guard", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    // Maya claims ownership while Devon is offline (server has ZERO draft from Devon yet)
    const mClaim = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/claim", "maya", {
      method: "POST",
      body: JSON.stringify({ expectedClaimVersion: 1 })
    });
    expect(mClaim.status).toBe(200);

    const offlineBrowserDraft =
      "Offline draft from Devon: verified pool heater thermostat & 1 PM check-in window.";

    const beforeBlock = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    const msgCountBefore = beforeBlock.data.thread.messages.length;
    expect(beforeBlock.data.thread.drafts.devon).toBeUndefined();

    // Devon reconnects and attempts send -> server rejects with 409 and leaves server draft & messages unchanged!
    const blocked = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/reply", "devon", {
      method: "POST",
      body: JSON.stringify({ body: offlineBrowserDraft, expectedDraftRevision: 0 })
    });
    expect(blocked.status).toBe(409);
    expect(blocked.data.code).toBe("OWNERSHIP_CONFLICT");

    const threadAfterBlock = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    expect(threadAfterBlock.data.thread.drafts.devon).toBeUndefined();
    expect(threadAfterBlock.data.thread.messages).toHaveLength(msgCountBefore);
    expect(threadAfterBlock.data.thread.share.ownerId).toBe("maya");
    expect(
      threadAfterBlock.data.thread.auditTrail.some((a: any) => a.action === "SEND_BLOCKED")
    ).toBe(true);

    // Convert surviving browser draft to internal note passing expectedDraftRevision: 0 (no newer server draft exists)
    const converted = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft/convert-to-note",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({ body: offlineBrowserDraft, expectedDraftRevision: 0 })
      }
    );
    expect(converted.status).toBe(200);
    const updatedThread = converted.data.state.threads.find(
      (t: any) => t.threadId === "thr_wdr_4092"
    );
    expect(
      updatedThread.notes.some(
        (n: any) => n.source === "converted_draft" && n.body === offlineBrowserDraft
      )
    ).toBe(true);
    expect(updatedThread.drafts.devon).toBeUndefined();

    // Explicit takeover still enables clean send
    const takeover = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/takeover", "devon", {
      method: "POST"
    });
    expect(takeover.status).toBe(200);
    const replyOk = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/reply", "devon", {
      method: "POST",
      body: JSON.stringify({ body: "Confirmed 1 PM check-in and 84F pool!" })
    });
    expect(replyOk.status).toBe(200);
  });

  it("3. Shared Handoffs ACLs: revoking Devon blocks thread + shared attachment (403 ACCESS_REVOKED), and private mailbox attachments always return 403", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    const sharedOk = await apiJson(srv.baseUrl, "/api/attachments/att_itinerary_4092", "devon");
    expect(sharedOk.status).toBe(200);
    expect(sharedOk.data.attachment.filename).toBe("reservation-itinerary-WDR-4092.pdf");

    const privateDenied = await apiJson(srv.baseUrl, "/api/attachments/att_private_comp", "devon");
    expect(privateDenied.status).toBe(403);
    expect(privateDenied.data.code).toBe("ATTACHMENT_FORBIDDEN");

    const mayaPrivateOk = await apiJson(srv.baseUrl, "/api/attachments/att_private_comp", "maya");
    expect(mayaPrivateOk.status).toBe(200);

    const rev = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/revoke", "maya", {
      method: "POST",
      body: JSON.stringify({ targetOperatorId: "devon" })
    });
    expect(rev.status).toBe(200);

    const threadDenied = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    expect(threadDenied.status).toBe(403);
    expect(threadDenied.data.code).toBe("ACCESS_REVOKED");

    const attDenied = await apiJson(srv.baseUrl, "/api/attachments/att_itinerary_4092", "devon");
    expect(attDenied.status).toBe(403);
    expect(attDenied.data.code).toBe("ACCESS_REVOKED");
  });

  it("4. Reliable Outbox (Bug 2 regression): blocks Device-2 edit during CHECKING_DELIVERY (409) and reconciles strictly immutable v1 across restart", async () => {
    const dbPath = makeTempDb();
    const store1 = new WorkbenchStore(dbPath);
    const srv1 = await startTestServer(store1);
    cleanupList.push(() => cleanupDb(dbPath));

    // v1 accepted by mock provider, connection drops before ACK
    const droppedRes = await apiJson(srv1.baseUrl, "/api/outbox/out_wdr_4092/dispatch", "maya", {
      method: "POST",
      body: JSON.stringify({ faultMode: "drop_ack_after_accept", deviceId: "MacBook Pro (Maya)" })
    });
    expect(droppedRes.status).toBe(200);
    expect(droppedRes.data.item.status).toBe("CHECKING_DELIVERY");
    expect(droppedRes.data.item.inFlightVersion).toBe(1);
    expect(droppedRes.data.item.attempts).toHaveLength(1);
    expect(droppedRes.data.item.attempts[0].submittedVersion).toBe(1);

    // Attempt Device-2 edit while v1 delivery is unresolved -> MUST be blocked with 409!
    const blockedEdit = await apiJson(srv1.baseUrl, "/api/outbox/out_wdr_4092/edit", "maya", {
      method: "POST",
      body: JSON.stringify({
        body: "Device 2 unsubmitted v2 text that must NEVER be reported sent",
        deviceId: "iPhone 16 Pro (Device 2)",
        expectedVersion: 1
      })
    });
    expect(blockedEdit.status).toBe(409);
    expect(blockedEdit.data.code).toBe("DELIVERY_IN_PROGRESS");

    // Stop server & reopen SQLite DB to simulate real app restart
    await srv1.close();
    store1.close();

    const store2 = new WorkbenchStore(dbPath);
    const srv2 = await startTestServer(store2);
    cleanupList.push(async () => {
      await srv2.close();
      store2.close();
    });

    const reconciledRes = await apiJson(
      srv2.baseUrl,
      "/api/outbox/out_wdr_4092/reconcile",
      "maya",
      {
        method: "POST",
        body: JSON.stringify({ providerReachable: true })
      }
    );
    expect(reconciledRes.status).toBe(200);
    expect(reconciledRes.data.item.status).toBe("SENT");
    expect(reconciledRes.data.item.draftVersion).toBe(1);
    expect(reconciledRes.data.item.deliveredVersion).toBe(1);
    expect(reconciledRes.data.item.deliveredBody).not.toContain("unsubmitted v2");

    // Provider ledger contains EXACTLY ONE v1 copy!
    const copies = reconciledRes.data.state.providerSentLog.filter(
      (p: any) => p.idempotencyKey === reconciledRes.data.item.idempotencyKey
    );
    expect(copies).toHaveLength(1);
    expect(copies[0].draftVersion).toBe(1);
  });

  it("5. Reliable Outbox: holds uncertain delivery in NEEDS_REVIEW without blind resend, then allows safe idempotent retry", () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    cleanupList.push(() => {
      store.close();
      cleanupDb(dbPath);
    });

    const timedOut = store.dispatchOutbox("out_pool_8841", "uncertain_timeout", "MacBook Pro (Maya)");
    expect(timedOut.status).toBe("CHECKING_DELIVERY");

    const held = store.restartAndReconcileOutbox("out_pool_8841", true);
    expect(held.status).toBe("NEEDS_REVIEW");
    expect(store.getWorkspaceState("maya").providerSentLog).toHaveLength(0);

    const retried = store.confirmManualRetryOutbox("out_pool_8841");
    expect(retried.status).toBe("SENT");
    expect(retried.deliveredVersion).toBe(1);
    const copies = store
      .getWorkspaceState("maya")
      .providerSentLog.filter((p) => p.idempotencyKey === retried.idempotencyKey);
    expect(copies).toHaveLength(1);
  });

  it("6. Reliable Outbox: second-device edit BEFORE dispatch bumps draftVersion and blocks stale Device 1 timer sends (409)", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    const updatedBody = "Updated from iPhone: 12:30 PM early check-in is approved and pool is heated to 84F!";
    const editRes = await apiJson(srv.baseUrl, "/api/outbox/out_wdr_4092/edit", "maya", {
      method: "POST",
      body: JSON.stringify({
        body: updatedBody,
        deviceId: "iPhone 16 Pro (Device 2)",
        expectedVersion: 1
      })
    });
    expect(editRes.status).toBe(200);
    expect(editRes.data.item.draftVersion).toBe(2);

    const staleSend = await apiJson(srv.baseUrl, "/api/outbox/out_wdr_4092/dispatch", "maya", {
      method: "POST",
      body: JSON.stringify({
        faultMode: "clean",
        deviceId: "MacBook Pro (Stale Timer)",
        expectedVersion: 1
      })
    });
    expect(staleSend.status).toBe(409);
    expect(staleSend.data.code).toBe("STALE_DRAFT_VERSION");

    const v2Send = await apiJson(srv.baseUrl, "/api/outbox/out_wdr_4092/dispatch", "maya", {
      method: "POST",
      body: JSON.stringify({ faultMode: "clean", expectedVersion: 2 })
    });
    expect(v2Send.status).toBe(200);
    expect(v2Send.data.item.deliveredVersion).toBe(2);
    expect(v2Send.data.state.providerSentLog[0].body).toBe(updatedBody);
  });

  it("refuses to infer a default finance rule for unsupported requests", () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    cleanupList.push(() => { store.close(); cleanupDb(dbPath); });
    expect(() => store.previewInboxRule("Send conference invites to Team")).toThrow();
    expect(() => store.previewInboxRule("Move receipts to nowhere")).toThrow();
    expect(() => store.previewInboxRule("Do not move invoices to Finance")).toThrow();
    expect(() => store.previewInboxRule("Move receipts to Finance except")).toThrow();
    expect(store.previewInboxRule("Put receipts in Finance").ast.matchPredicates[0].terms).toEqual(["receipt"]);
  });

  it("limits rule preview and undo to threads visible to the active operator", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => { await srv.close(); store.close(); cleanupDb(dbPath); });
    const rule = "Put receipts and invoices in Finance";
    const visible = new Set(store.getWorkspaceState("devon").threads.map(thread => thread.threadId));
    const res = await apiJson(srv.baseUrl, "/api/rules/preview", "devon", {
      method: "POST", body: JSON.stringify({plainEnglish:rule})
    });
    for(const row of res.data.preview.movedThreads) expect(visible.has(row.threadId)).toBe(true);
    const preview = store.previewInboxRule(rule);
    store.applyInboxRule(rule, preview.planHash);
    expect(store.getWorkspaceState("devon").canUndoRule).toBe(false);
    const undo = await apiJson(srv.baseUrl, "/api/rules/undo", "devon", {method:"POST"});
    expect(undo.status).toBe(403);
    expect(store.getWorkspaceState("maya").canUndoRule).toBe(true);
  });

  it("7. Inbox Rules with Preview: broad receipts/invoices rule surfaces urgent overdue invoice warning BEFORE moving", () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    cleanupList.push(() => {
      store.close();
      cleanupDb(dbPath);
    });

    const preview = store.previewInboxRule("Put receipts and invoices in Finance");
    expect(preview.evalTimeMs).toBeLessThan(50);
    expect(preview.planHash).toBeTruthy();
    expect(preview.movedThreads.some((m) => m.threadId === "thr_invoice_overdue")).toBe(true);
    expect(preview.warning).toContain("Invoice #8841 OVERDUE");
    expect(
      store.getWorkspaceState("maya").threads.find((t) => t.threadId === "thr_invoice_overdue")?.split
    ).toBe("important");
  });

  it("8. Inbox Rules (Bug 3 regression): server rejects Apply with stale planHash after rule edit OR mailbox change (409 STALE_RULE_PREVIEW)", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    // Preview broad rule first
    const broadPreview = await apiJson(srv.baseUrl, "/api/rules/preview", "maya", {
      method: "POST",
      body: JSON.stringify({ plainEnglish: "Put receipts and invoices in Finance" })
    });
    expect(broadPreview.status).toBe(200);
    const broadPlanHash = broadPreview.data.preview.planHash;

    // 1. Try applying edited exception rule using the OLD broad planHash -> 409!
    const staleRuleApply = await apiJson(srv.baseUrl, "/api/rules/apply", "maya", {
      method: "POST",
      body: JSON.stringify({
        plainEnglish: "Put receipts in Finance, but keep overdue invoices in Important",
        expectedPlanHash: broadPlanHash,
        ast: broadPreview.data.preview.ast
      })
    });
    expect(staleRuleApply.status).toBe(409);
    expect(staleRuleApply.data.code).toBe("STALE_RULE_PREVIEW");

    // 2. Preview safe rule, then mutate mailbox before applying -> 409!
    const safePreview1 = await apiJson(srv.baseUrl, "/api/rules/preview", "maya", {
      method: "POST",
      body: JSON.stringify({
        plainEnglish: "Put receipts in Finance, but keep overdue invoices in Important"
      })
    });
    const safePlanHash1 = safePreview1.data.preview.planHash;

    // Move one receipt manually so mailbox state invalidates safePlanHash1
    await apiJson(srv.baseUrl, "/api/threads/thr_receipt_aws/move", "maya", {
      method: "POST",
      body: JSON.stringify({ targetSplit: "team" })
    });

    const staleMailboxApply = await apiJson(srv.baseUrl, "/api/rules/apply", "maya", {
      method: "POST",
      body: JSON.stringify({
        plainEnglish: "Put receipts in Finance, but keep overdue invoices in Important",
        expectedPlanHash: safePlanHash1
      })
    });
    expect(staleMailboxApply.status).toBe(409);
    expect(staleMailboxApply.data.code).toBe("STALE_RULE_PREVIEW");

    // Verify Vercel receipt did NOT move on rejected apply
    const stBefore = await apiJson(srv.baseUrl, "/api/state", "maya");
    expect(
      stBefore.data.threads.find((t: any) => t.threadId === "thr_receipt_vercel").split
    ).toBe("important");

    // Fresh preview succeeds and moves accurately while protecting Invoice #8841
    const safePreview2 = await apiJson(srv.baseUrl, "/api/rules/preview", "maya", {
      method: "POST",
      body: JSON.stringify({
        plainEnglish: "Put receipts in Finance, but keep overdue invoices in Important"
      })
    });
    const applyOk = await apiJson(srv.baseUrl, "/api/rules/apply", "maya", {
      method: "POST",
      body: JSON.stringify({
        plainEnglish: "Put receipts in Finance, but keep overdue invoices in Important",
        expectedPlanHash: safePreview2.data.preview.planHash,
        ast: safePreview2.data.preview.ast
      })
    });
    expect(applyOk.status).toBe(200);
    expect(
      applyOk.data.state.threads.find((t: any) => t.threadId === "thr_invoice_overdue").split
    ).toBe("important");
    expect(
      applyOk.data.state.threads.find((t: any) => t.threadId === "thr_receipt_vercel").split
    ).toBe("finance");
  });

  it("9. Inbox Rules (Bug 4 regression): revision-aware Undo restores only untouched rule moves and preserves later moves (including away-and-back!)", () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    cleanupList.push(() => {
      store.close();
      cleanupDb(dbPath);
    });

    const ruleText = "Put receipts in Finance, but keep overdue invoices in Important";
    const preview = store.previewInboxRule(ruleText);
    const applied = store.applyInboxRule(ruleText, preview.planHash, preview.ast);
    expect(applied.rule.movedCount).toBe(3);

    // 1. Manually move Vercel receipt: finance -> team (later change!)
    store.moveThreadSplit("thr_receipt_vercel", "maya", "team");

    // 2. Manually move Linear receipt away AND BACK: finance -> team -> finance (same split, higher revision!)
    store.moveThreadSplit("thr_receipt_linear", "maya", "team");
    store.moveThreadSplit("thr_receipt_linear", "maya", "finance");

    // 3. Leave AWS receipt untouched in finance (postMoveRevision matches!)
    const undo = store.undoLastInboxRule();
    expect(undo.restoredCount).toBe(1);
    expect(undo.skippedCount).toBe(2);
    expect(undo.restoredThreadIds).toEqual(["thr_receipt_aws"]);
    expect(undo.skippedThreadIds.sort()).toEqual(["thr_receipt_linear", "thr_receipt_vercel"]);

    // Verify observable final splits in SQLite
    const finalThreads = store.getWorkspaceState("maya").threads;
    expect(finalThreads.find((t) => t.threadId === "thr_receipt_aws")?.split).toBe("important");
    expect(finalThreads.find((t) => t.threadId === "thr_receipt_vercel")?.split).toBe("team");
    expect(finalThreads.find((t) => t.threadId === "thr_receipt_linear")?.split).toBe("finance");
    expect(finalThreads.find((t) => t.threadId === "thr_invoice_overdue")?.split).toBe("important");
  });

  it("10. Inbox Rules: supports Apply -> Undo -> Re-apply with monotonic revisions persisted across SQLite reopen", () => {
    const dbPath = makeTempDb();
    const store1 = new WorkbenchStore(dbPath);
    cleanupList.push(() => cleanupDb(dbPath));

    const ruleText = "Put receipts in Finance, but keep overdue invoices in Important";
    const p1 = store1.previewInboxRule(ruleText);
    const a1 = store1.applyInboxRule(ruleText, p1.planHash, p1.ast);
    expect(a1.rule.revision).toBe(1);

    const u1 = store1.undoLastInboxRule();
    expect(u1.restoredCount).toBe(3);
    expect(u1.skippedCount).toBe(0);

    const p2 = store1.previewInboxRule(ruleText);
    const a2 = store1.applyInboxRule(ruleText, p2.planHash, p2.ast);
    expect(a2.rule.revision).toBe(2);

    store1.close();
    const store2 = new WorkbenchStore(dbPath);
    cleanupList.push(() => store2.close());

    const persisted = store2.getWorkspaceState("maya");
    expect(persisted.threads.find((t) => t.threadId === "thr_receipt_vercel")?.split).toBe("finance");
    expect(persisted.savedRules.map((r) => r.revision)).toEqual([2, 1]);
  });

  it("11. Reset cleanly restores all synthetic threads, outbox items, attempts, and clears provider sent history", () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    cleanupList.push(() => {
      store.close();
      cleanupDb(dbPath);
    });

    store.claimOwnership("thr_wdr_4092", "maya", 1);
    store.dispatchOutbox("out_wdr_4092", "drop_ack_after_accept");
    const p = store.previewInboxRule("Put receipts in Finance, but keep overdue invoices in Important");
    store.applyInboxRule("Put receipts in Finance, but keep overdue invoices in Important", p.planHash, p.ast);

    store.resetDemo();
    const fresh = store.getWorkspaceState("maya");
    expect(fresh.threads.find((t) => t.threadId === "thr_wdr_4092")?.share.ownerId).toBeNull();
    expect(fresh.threads.find((t) => t.threadId === "thr_receipt_vercel")?.splitRevision).toBe(1);
    expect(fresh.providerSentLog).toHaveLength(0);
    expect(fresh.savedRules).toHaveLength(0);
    expect(fresh.outbox.every((o) => o.status === "SCHEDULED" && o.attempts.length === 0)).toBe(true);
  });

  it("12. Draft Sync CAS (Issue 1 regression): prevents stale Device A overwrite of Device B's Draft B (409 DRAFT_CONFLICT) while allowing non-conflicting reconnect sync", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    // Device A saves Draft A (base v0 -> v1)
    const saveA = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({
        body: "Draft A from Device A",
        savedOffline: false,
        expectedDraftRevision: 0
      })
    });
    expect(saveA.status).toBe(200);
    expect(saveA.data.draftRevision).toBe(1);

    // Device B saves newer Draft B (base v1 -> v2)
    const saveB = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({
        body: "Newer Draft B from Device B",
        savedOffline: false,
        expectedDraftRevision: 1
      })
    });
    expect(saveB.status).toBe(200);
    expect(saveB.data.draftRevision).toBe(2);

    // Device A reconnects with a pending offline edit branched from stale v1 -> MUST fail with 409 DRAFT_CONFLICT!
    const conflictRes = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({
        body: "Device A pending offline edit branched from v1",
        savedOffline: true,
        expectedDraftRevision: 1
      })
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.data.code).toBe("DRAFT_CONFLICT");
    expect(conflictRes.data.serverDraft.body).toBe("Newer Draft B from Device B");
    expect(conflictRes.data.serverDraft.draftRevision).toBe(2);

    // Server MUST still hold Draft B intact!
    const checkServer = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    expect(checkServer.data.thread.drafts.devon.body).toBe("Newer Draft B from Device B");
    expect(checkServer.data.thread.drafts.devon.draftRevision).toBe(2);

    // Normal non-conflicting reconnect edit based on current v2 succeeds cleanly -> v3
    const normalSync = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({
        body: "Normal offline edit based on v2",
        savedOffline: true,
        expectedDraftRevision: 2
      })
    });
    expect(normalSync.status).toBe(200);
    expect(normalSync.data.draftRevision).toBe(3);
  });

  it("13. Draft Local State Machine (Issue 1 regression): late ACK for an earlier edit never clears a newer local edit", async () => {
    const storeMap = new Map<string, string>();
    const fakeStorage = {
      get length() {
        return storeMap.size;
      },
      key(i: number) {
        return Array.from(storeMap.keys())[i] ?? null;
      },
      getItem(k: string) {
        return storeMap.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        storeMap.set(k, v);
      },
      removeItem(k: string) {
        storeMap.delete(k);
      }
    };
    (globalThis as any).window = { localStorage: fakeStorage };
    try {
      const storage = await import("../src/client/offlineStorage.js");
      const e1 = storage.recordPendingLocalDraft("ws1", "devA", "devon", "thr_wdr_4092", "Draft 1", 0);
      expect(e1?.syncState).toBe("pending");
      expect(e1?.localEditSeq).toBe(1);

      // User types a newer local edit BEFORE Draft 1's server ACK arrives!
      const e2 = storage.recordPendingLocalDraft("ws1", "devA", "devon", "thr_wdr_4092", "Draft 2 (newer)", 0);
      expect(e2?.localEditSeq).toBe(2);

      // Late ACK arrives for seq 1 -> MUST NOT clear seq 2 or mark Draft 2 as synced!
      const afterLateAck = storage.acknowledgeLocalDraft("ws1", "devA", "devon", "thr_wdr_4092", 1, 1);
      expect(afterLateAck?.body).toBe("Draft 2 (newer)");
      expect(afterLateAck?.syncState).toBe("pending");
      expect(afterLateAck?.ackedEditSeq).toBe(1);
      expect(afterLateAck?.baseServerRevision).toBe(1);

      // ACK for seq 2 marks it cleanly synced
      const afterLatestAck = storage.acknowledgeLocalDraft("ws1", "devA", "devon", "thr_wdr_4092", 2, 2);
      expect(afterLatestAck?.syncState).toBe("synced");
      expect(afterLatestAck?.baseServerRevision).toBe(2);
    } finally {
      delete (globalThis as any).window;
    }
  });

  it("14. SQLite Migration (Issue 2 regression): atomically upgrades captured legacy pre-fix DB, opens twice idempotently, preserves outbox without resend, handles legacy rule conservatively, and supports full rule workflow", () => {
    const legacyFixture = path.resolve(process.cwd(), "tests", "fixtures", "legacy-pre-fix.sqlite3");
    expect(fs.existsSync(legacyFixture)).toBe(true);

    const dbPath = makeTempDb();
    fs.copyFileSync(legacyFixture, dbPath);
    cleanupList.push(() => cleanupDb(dbPath));

    // 1st open: runs atomic migration v1 -> v2 -> v3
    const store1 = new WorkbenchStore(dbPath);
    expect(store1.getSchemaVersion()).toBe(3);
    store1.close();

    // 2nd open: idempotent reopen on upgraded DB
    const store2 = new WorkbenchStore(dbPath);
    cleanupList.push(() => store2.close());
    expect(store2.getSchemaVersion()).toBe(3);

    const st = store2.getWorkspaceState("maya");

    // Preserved threads, ownership, notes, drafts, and monotonic draft revisions
    const leadThread = st.threads.find((t) => t.threadId === "thr_wdr_4092")!;
    expect(leadThread.share.ownerId).toBe("maya");
    expect(leadThread.share.claimVersion).toBe(2);
    expect(leadThread.notes.length).toBeGreaterThanOrEqual(1);
    expect(leadThread.drafts.devon?.body).toBe("Legacy saved draft from pre-fix build");
    expect(leadThread.drafts.devon?.draftRevision).toBe(1);
    expect(leadThread.draftRevisions.devon).toBe(1);

    // Preserved accepted & unresolved outbox records WITHOUT triggering any resend!
    expect(st.providerSentLog).toHaveLength(2);
    const unresolvedOutbox = st.outbox.find((o) => o.outboxId === "out_wdr_4092")!;
    expect(unresolvedOutbox.status).toBe("CHECKING_DELIVERY");
    expect(unresolvedOutbox.inFlightVersion).toBe(1);
    const sentOutbox = st.outbox.find((o) => o.outboxId === "out_pool_8841")!;
    expect(sentOutbox.status).toBe("SENT");
    expect(sentOutbox.deliveredVersion).toBe(1);

    // Conservative handling of pre-upgrade legacy rule (refuses unsafe overwrite!)
    expect(st.savedRules).toHaveLength(1);
    expect(st.savedRules[0].legacyUnsafeUndo).toBe(true);
    expect(st.canUndoRule).toBe(false);
    expect(() => store2.undoLastInboxRule()).toThrow(/pre-?dates|before split-revision/i);
    expect(st.threads.find((t) => t.threadId === "thr_receipt_aws")?.split).toBe("finance");

    // Manual move works cleanly after migration (split_revision increments!)
    const movedManual = store2.moveThreadSplit("thr_guest_vip", "maya", "team");
    expect(movedManual.split).toBe("team");
    expect(movedManual.splitRevision).toBe(2);

    // Full Preview -> Apply -> Manual Move -> Revision-Aware Undo works on migrated DB!
    const ruleText = "Put receipts in Finance, but keep overdue invoices in Important";
    const preview = store2.previewInboxRule(ruleText);
    // thr_receipt_aws is already in finance; Vercel & Linear move from important -> finance
    expect(preview.movedThreads.map((m) => m.threadId).sort()).toEqual([
      "thr_receipt_linear",
      "thr_receipt_vercel"
    ]);
    expect(preview.protectedThreads.map((p) => p.threadId)).toEqual(["thr_invoice_overdue"]);

    const applied = store2.applyInboxRule(ruleText, preview.planHash, preview.ast);
    expect(applied.rule.revision).toBe(2);
    expect(applied.rule.legacyUnsafeUndo).toBe(false);

    // Move Vercel manually after Apply -> Undo must restore Linear and skip Vercel!
    store2.moveThreadSplit("thr_receipt_vercel", "maya", "team");
    const undo = store2.undoLastInboxRule();
    expect(undo.restoredCount).toBe(1);
    expect(undo.skippedCount).toBe(1);
    expect(undo.restoredThreadIds).toEqual(["thr_receipt_linear"]);
    expect(undo.skippedThreadIds).toEqual(["thr_receipt_vercel"]);

    const finalThreads = store2.getWorkspaceState("maya").threads;
    expect(finalThreads.find((t) => t.threadId === "thr_receipt_linear")?.split).toBe("important");
    expect(finalThreads.find((t) => t.threadId === "thr_receipt_vercel")?.split).toBe("team");
    expect(finalThreads.find((t) => t.threadId === "thr_invoice_overdue")?.split).toBe("important");
  });

  it("15. Shared Handoffs (Stale Send regression): rejected Send leaves newer server Draft B, draft_revision, and outbound messages strictly unchanged while logging SEND_BLOCKED", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    // Maya owns the reply
    const mClaim = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/claim", "maya", {
      method: "POST",
      body: JSON.stringify({ expectedClaimVersion: 1 })
    });
    expect(mClaim.status).toBe(200);

    // Device A saves Draft A (v1)
    const saveA = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({ body: "Stale Draft A from Device A", expectedDraftRevision: 0 })
    });
    expect(saveA.status).toBe(200);
    expect(saveA.data.draftRevision).toBe(1);

    // Device B saves newer Draft B (v2)
    const saveB = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({ body: "Newer Draft B from Device B", expectedDraftRevision: 1 })
    });
    expect(saveB.status).toBe(200);
    expect(saveB.data.draftRevision).toBe(2);

    const before = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    const msgCountBefore = before.data.thread.messages.length;
    const noteCountBefore = before.data.thread.notes.length;

    // Device A attempts Send with stale Draft A (expectedDraftRevision: 1) while Maya owns reply
    const staleSendOwnedByMaya = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/reply",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({
          body: "Stale Draft A from Device A",
          expectedDraftRevision: 1
        })
      }
    );
    expect(staleSendOwnedByMaya.status).toBe(409);
    expect(staleSendOwnedByMaya.data.code).toBe("OWNERSHIP_CONFLICT");
    expect(staleSendOwnedByMaya.data.draftConflict).toBe(true);
    expect(staleSendOwnedByMaya.data.serverDraft.body).toBe("Newer Draft B from Device B");
    expect(staleSendOwnedByMaya.data.serverDraft.draftRevision).toBe(2);

    // Server draft MUST remain exact Draft B (v2), zero new messages, zero new notes, SEND_BLOCKED logged
    const afterOwnedByMaya = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    expect(afterOwnedByMaya.data.thread.drafts.devon.body).toBe("Newer Draft B from Device B");
    expect(afterOwnedByMaya.data.thread.drafts.devon.draftRevision).toBe(2);
    expect(afterOwnedByMaya.data.thread.messages).toHaveLength(msgCountBefore);
    expect(afterOwnedByMaya.data.thread.notes).toHaveLength(noteCountBefore);
    expect(
      afterOwnedByMaya.data.thread.auditTrail.some((a: any) => a.action === "SEND_BLOCKED")
    ).toBe(true);

    // Even if Devon takes over ownership, sending stale Draft A (v1) MUST fail with 409 DRAFT_CONFLICT
    const takeover = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/takeover", "devon", {
      method: "POST"
    });
    expect(takeover.status).toBe(200);

    const staleSendOwnedByDevon = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/reply",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({
          body: "Stale Draft A from Device A",
          expectedDraftRevision: 1
        })
      }
    );
    expect(staleSendOwnedByDevon.status).toBe(409);
    expect(staleSendOwnedByDevon.data.code).toBe("DRAFT_CONFLICT");
    expect(staleSendOwnedByDevon.data.draftConflict).toBe(true);
    expect(staleSendOwnedByDevon.data.serverDraft.body).toBe("Newer Draft B from Device B");
    expect(staleSendOwnedByDevon.data.serverDraft.draftRevision).toBe(2);

    const afterOwnedByDevon = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    expect(afterOwnedByDevon.data.thread.drafts.devon.body).toBe("Newer Draft B from Device B");
    expect(afterOwnedByDevon.data.thread.drafts.devon.draftRevision).toBe(2);
    expect(afterOwnedByDevon.data.thread.messages).toHaveLength(msgCountBefore);
    expect(afterOwnedByDevon.data.thread.notes).toHaveLength(noteCountBefore);
  });

  it("16. Shared Handoffs (Stale Convert to Note regression): stale Convert returns 409 DRAFT_CONFLICT, preserves newer Draft B (v2), and creates zero notes", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    // Maya claims reply
    await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/claim", "maya", {
      method: "POST",
      body: JSON.stringify({ expectedClaimVersion: 1 })
    });

    // Device A saves Draft A (v1) -> Device B saves newer Draft B (v2)
    await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({ body: "Stale Draft A from Device A", expectedDraftRevision: 0 })
    });
    await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({ body: "Newer Draft B from Device B", expectedDraftRevision: 1 })
    });

    const before = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    const noteCountBefore = before.data.thread.notes.length;
    const msgCountBefore = before.data.thread.messages.length;

    // Device A attempts Convert to Note with stale Draft A (expectedDraftRevision: 1)
    const staleConvert = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft/convert-to-note",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({
          body: "Stale Draft A from Device A",
          expectedDraftRevision: 1
        })
      }
    );
    expect(staleConvert.status).toBe(409);
    expect(staleConvert.data.code).toBe("DRAFT_CONFLICT");
    expect(staleConvert.data.draftConflict).toBe(true);
    expect(staleConvert.data.serverDraft.body).toBe("Newer Draft B from Device B");
    expect(staleConvert.data.serverDraft.draftRevision).toBe(2);

    // Server draft B (v2) MUST survive intact; zero new notes and zero outbound messages created
    const afterStaleConvert = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    expect(afterStaleConvert.data.thread.drafts.devon.body).toBe("Newer Draft B from Device B");
    expect(afterStaleConvert.data.thread.drafts.devon.draftRevision).toBe(2);
    expect(afterStaleConvert.data.thread.notes).toHaveLength(noteCountBefore);
    expect(afterStaleConvert.data.thread.messages).toHaveLength(msgCountBefore);

    // Converting with matching revision (v2) succeeds cleanly
    const validConvert = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft/convert-to-note",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({
          body: "Newer Draft B from Device B",
          expectedDraftRevision: 2
        })
      }
    );
    expect(validConvert.status).toBe(200);
    const updatedThread = validConvert.data.state.threads.find(
      (t: any) => t.threadId === "thr_wdr_4092"
    );
    expect(updatedThread.drafts.devon).toBeUndefined();
    expect(updatedThread.notes).toHaveLength(noteCountBefore + 1);
    expect(updatedThread.notes.some((n: any) => n.body === "Newer Draft B from Device B")).toBe(
      true
    );
  });

  it("17. Monotonic Draft Revisions (ABA regression): Device B converts v1 and saves replacement (v3); stale Device A Convert, Save, and Send all reject with 409 and preserve replacement", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    // Maya claims ownership
    await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/claim", "maya", {
      method: "POST",
      body: JSON.stringify({ expectedClaimVersion: 1 })
    });

    // Device A saves Draft v1
    const saveV1 = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({ body: "Original Draft v1 from Device A", expectedDraftRevision: 0 })
    });
    expect(saveV1.status).toBe(200);
    expect(saveV1.data.draftRevision).toBe(1);

    // Device B converts v1 to a note -> monotonic revision advances to 2 even though body is cleared!
    const convertV1 = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft/convert-to-note",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({ body: "Original Draft v1 from Device A", expectedDraftRevision: 1 })
      }
    );
    expect(convertV1.status).toBe(200);
    const afterConvertThread = convertV1.data.state.threads.find(
      (t: any) => t.threadId === "thr_wdr_4092"
    );
    expect(afterConvertThread.drafts.devon).toBeUndefined();
    expect(afterConvertThread.draftRevisions.devon).toBe(2);

    // While server has no active draft (v2 tombstone), stale Device A (v1) MUST fail Save & Convert
    const staleSaveAfterDelete = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({
          body: "Offline reconnect edit branched from v1",
          savedOffline: true,
          expectedDraftRevision: 1
        })
      }
    );
    expect(staleSaveAfterDelete.status).toBe(409);
    expect(staleSaveAfterDelete.data.code).toBe("DRAFT_CONFLICT");
    expect(staleSaveAfterDelete.data.currentDraftRevision).toBe(2);
    expect(staleSaveAfterDelete.data.serverDraft).toBeNull();

    // Refreshed Device B saves a replacement draft using expectedDraftRevision: 2 -> MUST get v3 (NOT v1!)
    const saveReplacement = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({
          body: "Replacement Draft saved on Device B",
          expectedDraftRevision: 2
        })
      }
    );
    expect(saveReplacement.status).toBe(200);
    expect(saveReplacement.data.draftRevision).toBe(3);

    const beforeStale = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    const notesBefore = beforeStale.data.thread.notes.length;
    const msgsBefore = beforeStale.data.thread.messages.length;

    // Device A (still holding stale v1) attempts Convert -> MUST return 409 DRAFT_CONFLICT, create 0 notes, and preserve v3!
    const staleConvert = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft/convert-to-note",
      "devon",
      {
        method: "POST",
        body: JSON.stringify({
          body: "Original Draft v1 from Device A",
          expectedDraftRevision: 1
        })
      }
    );
    expect(staleConvert.status).toBe(409);
    expect(staleConvert.data.code).toBe("DRAFT_CONFLICT");
    expect(staleConvert.data.currentDraftRevision).toBe(3);
    expect(staleConvert.data.serverDraft.body).toBe("Replacement Draft saved on Device B");
    expect(staleConvert.data.serverDraft.draftRevision).toBe(3);

    // Stale Device A Save & Send also reject with 409 and preserve v3!
    const staleSave = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "devon", {
      method: "POST",
      body: JSON.stringify({
        body: "Original Draft v1 from Device A",
        expectedDraftRevision: 1
      })
    });
    expect(staleSave.status).toBe(409);
    expect(staleSave.data.code).toBe("DRAFT_CONFLICT");

    const staleSend = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/reply", "devon", {
      method: "POST",
      body: JSON.stringify({
        body: "Original Draft v1 from Device A",
        expectedDraftRevision: 1
      })
    });
    expect(staleSend.status).toBe(409);
    expect(staleSend.data.code).toBe("OWNERSHIP_CONFLICT");
    expect(staleSend.data.draftConflict).toBe(true);
    expect(staleSend.data.currentDraftRevision).toBe(3);

    // Assert server replacement text, revision, notes, and messages are strictly untouched
    const afterStale = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092", "devon");
    expect(afterStale.data.thread.drafts.devon.body).toBe("Replacement Draft saved on Device B");
    expect(afterStale.data.thread.drafts.devon.draftRevision).toBe(3);
    expect(afterStale.data.thread.draftRevisions.devon).toBe(3);
    expect(afterStale.data.thread.notes).toHaveLength(notesBefore);
    expect(afterStale.data.thread.messages).toHaveLength(msgsBefore);
  });

  it("18. Monotonic Draft Revisions: fresh device creates new drafts cleanly after Send, Convert, and Clear with strictly increasing revisions", async () => {
    const dbPath = makeTempDb();
    const store = new WorkbenchStore(dbPath);
    const srv = await startTestServer(store);
    cleanupList.push(async () => {
      await srv.close();
      store.close();
      cleanupDb(dbPath);
    });

    // Save v1 as Maya -> Send reply (clears draft & advances revision to v2)
    const d1 = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "maya", {
      method: "POST",
      body: JSON.stringify({ body: "Maya first reply draft", expectedDraftRevision: 0 })
    });
    expect(d1.data.draftRevision).toBe(1);

    const sent = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/reply", "maya", {
      method: "POST",
      body: JSON.stringify({ body: "Maya first reply draft", expectedDraftRevision: 1 })
    });
    expect(sent.status).toBe(200);
    const afterSendThread = sent.data.state.threads.find((t: any) => t.threadId === "thr_wdr_4092");
    expect(afterSendThread.drafts.maya).toBeUndefined();
    expect(afterSendThread.draftRevisions.maya).toBe(2);

    // Stale v1 send or save after Send MUST reject with 409 DRAFT_CONFLICT
    const staleAfterSend = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/reply", "maya", {
      method: "POST",
      body: JSON.stringify({ body: "Stale retry of v1", expectedDraftRevision: 1 })
    });
    expect(staleAfterSend.status).toBe(409);
    expect(staleAfterSend.data.code).toBe("DRAFT_CONFLICT");

    // Refreshed device uses draftRevisions.maya (2) -> creates new draft at v3!
    const d3 = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "maya", {
      method: "POST",
      body: JSON.stringify({ body: "Follow-up draft after Send", expectedDraftRevision: 2 })
    });
    expect(d3.status).toBe(200);
    expect(d3.data.draftRevision).toBe(3);

    // Clear draft via empty body -> advances monotonic revision to v4!
    const cleared = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "maya", {
      method: "POST",
      body: JSON.stringify({ body: "   ", expectedDraftRevision: 3 })
    });
    expect(cleared.status).toBe(200);
    expect(cleared.data.draftRevision).toBe(4);

    // Refreshed device saves after clear (expected 4) -> v5, converts (expected 5) -> v6, creates new draft (expected 6) -> v7!
    const d5 = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "maya", {
      method: "POST",
      body: JSON.stringify({ body: "Draft before convert", expectedDraftRevision: 4 })
    });
    expect(d5.data.draftRevision).toBe(5);

    const conv = await apiJson(
      srv.baseUrl,
      "/api/threads/thr_wdr_4092/draft/convert-to-note",
      "maya",
      {
        method: "POST",
        body: JSON.stringify({ body: "Draft before convert", expectedDraftRevision: 5 })
      }
    );
    expect(conv.status).toBe(200);
    expect(
      conv.data.state.threads.find((t: any) => t.threadId === "thr_wdr_4092").draftRevisions.maya
    ).toBe(6);

    const d7 = await apiJson(srv.baseUrl, "/api/threads/thr_wdr_4092/draft", "maya", {
      method: "POST",
      body: JSON.stringify({ body: "Fresh draft after convert", expectedDraftRevision: 6 })
    });
    expect(d7.status).toBe(200);
    expect(d7.data.draftRevision).toBe(7);
  });

  it("19. SQLite Migration v2 -> v3: upgrades a current-build v2 database, preserves active drafts, and enforces monotonic revisions afterward", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = makeTempDb();
    cleanupList.push(() => cleanupDb(dbPath));

    // Create a clean DB and roll it back to exact v2 state (before operator_draft_revisions existed)
    const bootstrap = new WorkbenchStore(dbPath);
    bootstrap.saveOperatorDraft("thr_wdr_4092", "devon", "v1 active draft", false, 0);
    bootstrap.saveOperatorDraft("thr_wdr_4092", "devon", "v2 active draft from v2 build", false, 1);
    bootstrap.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE operator_draft_revisions;
      DELETE FROM schema_migrations WHERE version >= 3;
      PRAGMA user_version = 2;
    `);
    raw.close();

    // Reopen with v3 store -> must atomically migrate v2 -> v3 and preserve active v2 draft!
    const upgraded = new WorkbenchStore(dbPath);
    cleanupList.push(() => upgraded.close());
    expect(upgraded.getSchemaVersion()).toBe(3);

    const thread = upgraded
      .getWorkspaceState("devon")
      .threads.find((t) => t.threadId === "thr_wdr_4092")!;
    expect(thread.drafts.devon?.body).toBe("v2 active draft from v2 build");
    expect(thread.drafts.devon?.draftRevision).toBe(2);
    expect(thread.draftRevisions.devon).toBe(2);

    // Converting preserved v2 draft advances monotonic revision to 3, and replacement gets 4!
    upgraded.convertDraftToNote("thr_wdr_4092", "devon", undefined, 2);
    const afterConvert = upgraded
      .getWorkspaceState("devon")
      .threads.find((t) => t.threadId === "thr_wdr_4092")!;
    expect(afterConvert.draftRevisions.devon).toBe(3);

    const replacement = upgraded.saveOperatorDraft(
      "thr_wdr_4092",
      "devon",
      "Post-upgrade replacement draft",
      false,
      3
    );
    expect(replacement.draftRevision).toBe(4);
  });
});
