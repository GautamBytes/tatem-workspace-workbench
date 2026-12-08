import React, { useEffect, useRef, useState } from "react";
import type {
  OperatorId,
  SplitId,
  ThreadItem,
  WorkspaceStateResponse
} from "../../shared/types.js";
import {
  addNote,
  ApiError,
  claimThread,
  convertDraftToNoteApi,
  fetchWorkspaceState,
  moveThreadSplitApi,
  probeAttachment,
  revokeThreadAccess,
  saveDraft,
  sendReplyApi,
  shareThreadAccess,
  takeOverThread
} from "../api.js";
import type { ConflictServerDraft, StoredLocalDraft } from "../offlineStorage.js";

interface Props {
  state: WorkspaceStateResponse;
  activeOperator: OperatorId;
  activeSplit: SplitId;
  selectedThreadId: string;
  offlineMode: boolean;
  localDrafts: Record<string, StoredLocalDraft>;
  onSelectSplit: (split: SplitId) => void;
  onSelectThread: (threadId: string) => void;
  onSwitchOperator: (op: OperatorId) => void;
  onToggleOffline: (offline: boolean) => void;
  onRecordPendingDraft: (
    threadId: string,
    operatorId: OperatorId,
    body: string,
    baseServerRevision: number
  ) => void;
  onAcknowledgeDraft: (
    threadId: string,
    operatorId: OperatorId,
    ackedSeq: number,
    serverDraftRevision: number
  ) => void;
  onMarkDraftConflict: (
    threadId: string,
    operatorId: OperatorId,
    serverDraft: ConflictServerDraft | null,
    currentServerRevision?: number | null
  ) => void;
  onAdoptServerDraft: (
    threadId: string,
    operatorId: OperatorId,
    body: string,
    serverDraftRevision: number
  ) => void;
  onClearLocalDraft: (threadId: string, operatorId: OperatorId) => void;
  onStateChange: (next: WorkspaceStateResponse) => void;
  onBanner: (banner: { tone: "green" | "amber" | "danger"; text: string } | null) => void;
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
}

export const HandoffView: React.FC<Props> = ({
  state,
  activeOperator,
  activeSplit,
  selectedThreadId,
  offlineMode,
  localDrafts,
  onSelectSplit,
  onSelectThread,
  onSwitchOperator,
  onToggleOffline,
  onRecordPendingDraft,
  onAcknowledgeDraft,
  onMarkDraftConflict,
  onAdoptServerDraft,
  onClearLocalDraft,
  onStateChange,
  onBanner
}) => {
  const splitThreads = state.threads.filter((t) => t.split === activeSplit);
  const selected: ThreadItem | null =
    splitThreads.find((t) => t.threadId === selectedThreadId) ??
    state.threads.find((t) => t.threadId === selectedThreadId) ??
    splitThreads[0] ??
    state.threads[0] ??
    null;

  const optionRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [replyText, setReplyText] = useState("");
  const [noteText, setNoteText] = useState("");
  const [busy, setBusy] = useState(false);
  const [aclProbe, setAclProbe] = useState<{
    label: string;
    status: number;
    ok: boolean;
    detail: string;
  } | null>(null);

  const draftKey = selected ? `${selected.threadId}:${activeOperator}` : "";
  const localDraft = draftKey ? localDrafts[draftKey] ?? null : null;
  const serverDraft = selected?.drafts[activeOperator] ?? null;
  const serverDraftRevision =
    selected?.draftRevisions?.[activeOperator] ?? serverDraft?.draftRevision ?? 0;

  useEffect(() => {
    if (!selected) {
      setReplyText("");
      return;
    }
    if (localDraft) {
      setReplyText(localDraft.body);
    } else if (serverDraft) {
      setReplyText(serverDraft.body);
    } else {
      setReplyText("");
    }
  }, [
    selected?.threadId,
    activeOperator,
    localDraft?.body,
    localDraft?.syncState,
    serverDraft?.body,
    serverDraft?.draftRevision
  ]);

  const isOwnedByOther =
    Boolean(selected?.share.ownerId) && selected?.share.ownerId !== activeOperator;
  const ownerProfile = selected?.share.ownerId ? state.operators[selected.share.ownerId] : null;
  const devonRevoked = selected?.share.revokedOperators.includes("devon") ?? false;
  const hasSurvivingDraft = Boolean(
    selected && (replyText.trim() || localDraft?.body?.trim() || serverDraft?.body?.trim())
  );

  const handleListKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (splitThreads.length === 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowDown" || e.key === "j") nextIdx = Math.min(splitThreads.length - 1, index + 1);
    else if (e.key === "ArrowUp" || e.key === "k") nextIdx = Math.max(0, index - 1);
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = splitThreads.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const target = splitThreads[nextIdx];
    if (!target) return;
    onSelectThread(target.threadId);
    optionRefs.current[target.threadId]?.focus();
  };

  const handleReplyChange = (next: string) => {
    setReplyText(next);
    if (selected) {
      onRecordPendingDraft(selected.threadId, activeOperator, next, serverDraftRevision);
    }
  };

  const handleSaveDraft = async (forceRevision?: number) => {
    if (!selected) return;
    const baseRev =
      forceRevision !== undefined
        ? forceRevision
        : localDraft
          ? localDraft.baseServerRevision
          : serverDraftRevision;

    // Ensure local pending entry exists and capture exact localEditSeq before network call
    let sentSeq = localDraft?.localEditSeq ?? 1;
    if (!localDraft || localDraft.body !== replyText) {
      onRecordPendingDraft(selected.threadId, activeOperator, replyText, baseRev);
      sentSeq = (localDraft?.localEditSeq ?? 0) + 1;
    }

    if (offlineMode) {
      onBanner({
        tone: "amber",
        text: `Saved ${state.operators[activeOperator].name}’s pending draft to browser storage while offline (survives reload).`
      });
      return;
    }

    setBusy(true);
    try {
      const res = await saveDraft(activeOperator, selected.threadId, replyText, false, baseRev);
      // Only acknowledge this exact localEditSeq — newer edits typed in-flight stay pending!
      onAcknowledgeDraft(selected.threadId, activeOperator, sentSeq, res.draftRevision);
      onStateChange(res.state);
      onBanner({
        tone: "green",
        text: `Draft synced cleanly to server (v${res.draftRevision}).`
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "DRAFT_CONFLICT") {
        const conflictDraft = (err.details.serverDraft ?? null) as ConflictServerDraft | null;
        const conflictRev =
          typeof err.details.currentDraftRevision === "number"
            ? err.details.currentDraftRevision
            : conflictDraft?.draftRevision ?? serverDraftRevision;
        onMarkDraftConflict(selected.threadId, activeOperator, conflictDraft, conflictRev);
        onBanner({
          tone: "amber",
          text: `[409 DRAFT_CONFLICT] ${err.message}`
        });
      } else {
        onBanner({
          tone: "amber",
          text: `Sync failed (${err instanceof Error ? err.message : "offline"}) — pending draft remains preserved in browser storage.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleKeepServerDraft = () => {
    if (!selected) return;
    const target = localDraft?.conflictServerDraft ?? serverDraft;
    if (target) {
      onAdoptServerDraft(selected.threadId, activeOperator, target.body, target.draftRevision);
      setReplyText(target.body);
      onBanner({
        tone: "green",
        text: `Kept newer server draft (v${target.draftRevision}).`
      });
    } else {
      const latestRev = localDraft?.conflictServerRevision ?? serverDraftRevision;
      onClearLocalDraft(selected.threadId, activeOperator);
      setReplyText("");
      onBanner({
        tone: "green",
        text: `Accepted cleared server draft state (v${latestRev}).`
      });
    }
  };

  const handleOverwriteWithLocalDraft = async () => {
    if (!selected) return;
    const latestServerRev =
      localDraft?.conflictServerRevision ??
      localDraft?.conflictServerDraft?.draftRevision ??
      serverDraftRevision;
    await handleSaveDraft(latestServerRev);
  };

  const handleMoveSplit = async (targetSplit: SplitId) => {
    if (!selected || selected.split === targetSplit) return;
    if (offlineMode) {
      onBanner({ tone: "amber", text: "Reconnect to move thread splits." });
      return;
    }
    setBusy(true);
    try {
      const res = await moveThreadSplitApi(activeOperator, selected.threadId, targetSplit);
      onStateChange(res.state);
      onSelectSplit(targetSplit);
      onBanner({ tone: "green", text: res.message });
    } catch (err) {
      onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Move failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleClaim = async (assignTo?: OperatorId) => {
    if (!selected) return;
    if (offlineMode) {
      onBanner({
        tone: "amber",
        text: "You are offline — ownership claims require sync to prevent concurrent double-claims."
      });
      return;
    }
    setBusy(true);
    try {
      const res = await claimThread(
        activeOperator,
        selected.threadId,
        selected.share.claimVersion,
        assignTo
      );
      onStateChange(res.state);
      onBanner({
        tone: "green",
        text: `Reply ownership claimed (v${selected.share.claimVersion + 1}).`
      });
    } catch (err) {
      const msg = err instanceof ApiError ? `[${err.status} ${err.code}] ${err.message}` : String(err);
      onBanner({ tone: "danger", text: msg });
    } finally {
      setBusy(false);
    }
  };

  const handleTakeOver = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = await takeOverThread(activeOperator, selected.threadId);
      onStateChange(res.state);
      onBanner({
        tone: "green",
        text: `${state.operators[activeOperator].name} took over reply ownership. You can now send cleanly.`
      });
    } catch (err) {
      onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Takeover failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleConvertDraftToNote = async () => {
    if (!selected) return;
    const baseRev = localDraft?.baseServerRevision ?? serverDraftRevision;
    const bodyToConvert = replyText.trim() || localDraft?.body?.trim() || "";
    if (!localDraft && bodyToConvert) {
      onRecordPendingDraft(selected.threadId, activeOperator, bodyToConvert, baseRev);
    }

    setBusy(true);
    try {
      const res = await convertDraftToNoteApi(
        activeOperator,
        selected.threadId,
        bodyToConvert,
        baseRev
      );
      onClearLocalDraft(selected.threadId, activeOperator);
      setReplyText("");
      onStateChange(res.state);
      onBanner({
        tone: "green",
        text: "Surviving draft converted into an internal handoff note — zero duplicate guest replies."
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "DRAFT_CONFLICT") {
        const conflictDraft = (err.details.serverDraft ?? null) as ConflictServerDraft | null;
        const conflictRev =
          typeof err.details.currentDraftRevision === "number"
            ? err.details.currentDraftRevision
            : conflictDraft?.draftRevision ?? serverDraftRevision;
        onMarkDraftConflict(selected.threadId, activeOperator, conflictDraft, conflictRev);
        onBanner({
          tone: "amber",
          text: `[409 DRAFT_CONFLICT] ${err.message}`
        });
        fetchWorkspaceState(activeOperator).then(onStateChange).catch(() => {});
      } else {
        onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Conversion failed" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSendReply = async () => {
    if (!selected || !replyText.trim()) return;
    const baseRev = localDraft?.baseServerRevision ?? serverDraftRevision;
    if (!localDraft || localDraft.body !== replyText) {
      onRecordPendingDraft(selected.threadId, activeOperator, replyText, baseRev);
    }

    if (offlineMode) {
      onBanner({
        tone: "amber",
        text: "Offline: send paused and pending draft preserved in browser storage until you reconnect."
      });
      return;
    }
    setBusy(true);
    try {
      const res = await sendReplyApi(activeOperator, selected.threadId, replyText, baseRev);
      onClearLocalDraft(selected.threadId, activeOperator);
      setReplyText("");
      onStateChange(res.state);
      onBanner({ tone: "green", text: "Guest reply sent cleanly as thread owner." });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (err.details.draftConflict || err.code === "DRAFT_CONFLICT") {
          const conflictDraft = (err.details.serverDraft ?? null) as ConflictServerDraft | null;
          const conflictRev =
            typeof err.details.currentDraftRevision === "number"
              ? err.details.currentDraftRevision
              : conflictDraft?.draftRevision ?? serverDraftRevision;
          onMarkDraftConflict(selected.threadId, activeOperator, conflictDraft, conflictRev);
        }
        onBanner({
          tone: "danger",
          text: `[409 ${err.code}] ${err.message}`
        });
        fetchWorkspaceState(activeOperator).then(onStateChange).catch(() => {});
      } else {
        onBanner({
          tone: "danger",
          text: `${err instanceof Error ? err.message : "Send failed"} — pending draft kept safe in browser storage.`
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected || !noteText.trim()) return;
    setBusy(true);
    try {
      const res = await addNote(activeOperator, selected.threadId, noteText);
      setNoteText("");
      onStateChange(res.state);
      onBanner({ tone: "green", text: "Internal handoff note added." });
    } catch (err) {
      onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Failed to add note" });
    } finally {
      setBusy(false);
    }
  };

  const handleSimulateOfflineConflict = async () => {
    setBusy(true);
    try {
      const targetThread = "thr_wdr_4092";
      const offlineDraft =
        "Hi Elena — 1:00 PM early check-in is all set! I also verified with Pacific Pool that heating to 84°F starts Friday morning.";
      const current = state.threads.find((t) => t.threadId === targetThread);
      const devonServerRev =
        current?.draftRevisions?.devon ?? current?.drafts.devon?.draftRevision ?? 0;

      // Save Devon's unsynced draft locally in scoped browser storage
      onRecordPendingDraft(targetThread, "devon", offlineDraft, devonServerRev);

      if (!current?.share.ownerId) {
        await claimThread("maya", targetThread, current?.share.claimVersion ?? 1, "maya");
      } else if (current.share.ownerId !== "maya") {
        await takeOverThread("maya", targetThread);
      }
      await addNote(
        "maya",
        targetThread,
        "Claimed while Devon was offline — confirming smart-lock activation at 12:45 PM before replying."
      );

      if (offlineMode) onToggleOffline(false);
      onSelectSplit("important");
      onSelectThread(targetThread);
      onSwitchOperator("devon");
      onBanner({
        tone: "amber",
        text: "Devon’s pending offline draft is persisted in browser storage, Maya owns the reply on the server, and Send is blocked until ownership is resolved."
      });
    } catch (err) {
      onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Simulation failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleRevokeDevon = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const res = devonRevoked
        ? await shareThreadAccess("maya", selected.threadId, "devon")
        : await revokeThreadAccess("maya", selected.threadId, "devon");
      onStateChange(res.state);
      setAclProbe(null);
      onBanner({ tone: "amber", text: res.message });
    } catch (err) {
      onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Access change failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleProbeAttachment = async (op: OperatorId, attId: string, label: string) => {
    setBusy(true);
    try {
      const res = await probeAttachment(op, attId);
      setAclProbe({
        label: `${state.operators[op].name} → ${label}`,
        status: res.status,
        ok: res.ok,
        detail: res.ok
          ? `${res.attachment?.filename} (${res.attachment?.sizeLabel}) — ${res.attachment?.summary}`
          : `${res.code}: ${res.error}`
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="view-header">
        <div>
          <h1 className="view-title">Shared Handoffs · Split Inbox</h1>
          <p className="view-sub">
            Share one guest conversation with a teammate, claim reply ownership atomically, sync
            drafts with per-revision CAS without overwriting newer devices, and enforce attachment
            ACLs.
          </p>
        </div>

        <div className="actions-row" style={{ marginTop: 0 }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={handleSimulateOfflineConflict}
          >
            Simulate Offline Claim Conflict
          </button>
        </div>
      </div>

      <div className="inbox-grid">
        {/* Left: Split Inbox Navigation */}
        <aside className="panel" style={{ padding: 12 }} aria-label="Split inboxes">
          <div className="section-label" style={{ paddingLeft: 6 }}>
            Split Inboxes
          </div>
          <div className="split-nav">
            {(
              [
                { id: "important", label: "Important", count: state.stats.importantCount },
                { id: "team", label: "Team", count: state.stats.teamCount },
                { id: "finance", label: "Finance", count: state.stats.financeCount }
              ] as const
            ).map((sp) => (
              <button
                key={sp.id}
                type="button"
                className={`split-btn ${activeSplit === sp.id ? "active" : ""}`}
                onClick={() => onSelectSplit(sp.id)}
              >
                <span>{sp.label}</span>
                <span className="pill">{sp.count}</span>
              </button>
            ))}
          </div>

          <div className="panel-subtle" style={{ marginTop: 14, padding: 10 }}>
            <div className="section-label" style={{ marginBottom: 4 }}>
              Keyboard
            </div>
            <div className="brand-sub" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span><span className="kbd">⌘K</span> Command palette</span>
              <span><span className="kbd">J</span> / <span className="kbd">K</span> Move thread</span>
              <span><span className="kbd">A</span> Claim reply</span>
              <span><span className="kbd">M</span> Light / Dark</span>
            </div>
          </div>
        </aside>

        {/* Middle: Thread Listbox */}
        <section className="panel" style={{ padding: 12 }} aria-label="Conversation list">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 8
            }}
          >
            <span className="section-label" style={{ margin: 0 }}>
              {activeSplit} ({splitThreads.length})
            </span>
            <span className="brand-sub">Single Tab stop · ↑/↓</span>
          </div>

          {splitThreads.length === 0 ? (
            <div className="panel-subtle" style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
              No conversations visible for {state.operators[activeOperator].name} in {activeSplit}.
            </div>
          ) : (
            <div className="thread-list" role="listbox" aria-label="Split inbox conversations">
              {splitThreads.map((thread, idx) => {
                const isSel = selected?.threadId === thread.threadId;
                const owner = thread.share.ownerId ? state.operators[thread.share.ownerId] : null;
                const rowLocal = localDrafts[`${thread.threadId}:${activeOperator}`];
                const rowServer = thread.drafts[activeOperator];

                return (
                  <button
                    key={thread.threadId}
                    ref={(el) => {
                      optionRefs.current[thread.threadId] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSel}
                    tabIndex={isSel ? 0 : -1}
                    className={`thread-row ${isSel ? "selected" : ""}`}
                    onClick={() => onSelectThread(thread.threadId)}
                    onKeyDown={(e) => handleListKeyDown(e, idx)}
                  >
                    <div className="row-head">
                      <span className="row-sender">{thread.senderName}</span>
                      {owner ? (
                        <span
                          className={`pill ${
                            owner.id === activeOperator ? "pill-green" : "pill-blue"
                          }`}
                        >
                          Owner: {owner.name.split(" ")[0]}
                        </span>
                      ) : thread.share.sharedWith.length > 0 ? (
                        <span className="pill">Unclaimed</span>
                      ) : null}
                    </div>
                    <div className="row-subject">{thread.subject}</div>
                    <div className="row-snippet">{thread.snippet}</div>
                    {(thread.reservationCode || rowLocal || rowServer) && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 2 }}>
                        {thread.reservationCode && (
                          <span className="pill">#{thread.reservationCode}</span>
                        )}
                        {rowLocal?.syncState === "conflict" ? (
                          <span className="pill pill-danger">Draft conflict</span>
                        ) : rowLocal?.syncState === "pending" ? (
                          <span className="pill pill-amber">Pending draft</span>
                        ) : rowServer ? (
                          <span className="pill pill-green">Draft v{rowServer.draftRevision}</span>
                        ) : null}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Right: Active Conversation */}
        <section className="panel" aria-label="Conversation detail">
          {!selected ? (
            <div style={{ padding: 24, color: "var(--ink-muted)" }}>
              Select a conversation to inspect ownership and handoffs.
            </div>
          ) : (
            <>
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                  paddingBottom: 14,
                  borderBottom: "1px solid var(--border-hairline)",
                  marginBottom: 14
                }}
              >
                <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                    {selected.reservationCode && (
                      <span className="pill pill-blue">
                        Reservation #{selected.reservationCode} · {selected.propertyName}
                      </span>
                    )}
                    <span className="pill">claim v{selected.share.claimVersion}</span>
                    <span className="pill">split r{selected.splitRevision}</span>
                    {selected.share.sharedWith.length > 0 && (
                      <span className="pill">
                        Shared with{" "}
                        {selected.share.sharedWith
                          .map((id) => state.operators[id].name.split(" ")[0])
                          .join(", ")}
                      </span>
                    )}
                  </div>
                  <h2 className="view-title" style={{ fontSize: 16 }}>
                    {selected.subject}
                  </h2>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                    <span style={{ color: "var(--ink-muted)" }}>Split:</span>
                    <select
                      aria-label="Move thread split"
                      className="btn btn-sm"
                      style={{ paddingRight: 8 }}
                      value={selected.split}
                      disabled={busy || offlineMode}
                      onChange={(e) => void handleMoveSplit(e.target.value as SplitId)}
                    >
                      <option value="important">Important</option>
                      <option value="team">Team</option>
                      <option value="finance">Finance</option>
                    </select>
                  </label>

                  {ownerProfile ? (
                    <span
                      className={`pill ${
                        ownerProfile.id === activeOperator ? "pill-green" : "pill-blue"
                      }`}
                    >
                      Owned by {ownerProfile.name}
                    </span>
                  ) : (
                    <span className="pill">No reply owner</span>
                  )}

                  {!isOwnedByOther && selected.share.ownerId !== activeOperator && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={() => handleClaim(activeOperator)}
                    >
                      Claim Reply <span className="kbd">A</span>
                    </button>
                  )}

                  {activeOperator === "maya" &&
                    selected.share.sharedWith.includes("devon") &&
                    selected.share.ownerId !== "devon" && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => handleClaim("devon")}
                      >
                        Assign to Devon
                      </button>
                    )}
                </div>
              </div>

              {isOwnedByOther && ownerProfile && (
                <div className="banner amber" role="status" style={{ marginBottom: 14 }}>
                  <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                    <strong>Send blocked — {ownerProfile.name} owns the next reply.</strong>{" "}
                    {hasSurvivingDraft
                      ? "Your offline draft survived intact below. Convert it to an internal note or explicitly take over ownership."
                      : "Wait for their reply or take over ownership before sending to the guest."}
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {hasSurvivingDraft && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        onClick={handleConvertDraftToNote}
                      >
                        Convert Draft to Internal Note
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={handleTakeOver}
                    >
                      Take Over Ownership
                    </button>
                  </div>
                </div>
              )}

              {/* Two-Device Draft Sync Conflict Resolution Banner */}
              {localDraft?.syncState === "conflict" && (
                <div className="banner danger" role="alert" style={{ marginBottom: 14 }}>
                  <div style={{ width: "100%" }}>
                    <strong>Draft sync conflict — another device saved a newer version.</strong>
                    <div className="equal-two-col" style={{ marginTop: 10 }}>
                      <div className="panel-subtle">
                        <div className="section-label">
                          Your Pending Offline Draft (based on v{localDraft.baseServerRevision})
                        </div>
                        <div style={{ fontSize: 12.5, whiteSpace: "pre-wrap" }}>{localDraft.body}</div>
                      </div>
                      <div className="panel-subtle">
                        <div className="section-label">
                          Server Draft (v
                          {localDraft.conflictServerRevision ??
                            localDraft.conflictServerDraft?.draftRevision ??
                            serverDraftRevision}
                          )
                        </div>
                        <div style={{ fontSize: 12.5, whiteSpace: "pre-wrap" }}>
                          {localDraft.conflictServerDraft?.body ??
                            serverDraft?.body ??
                            "(cleared, sent, or converted on another device)"}
                        </div>
                      </div>
                    </div>
                    <div className="actions-row">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        onClick={handleKeepServerDraft}
                      >
                        {localDraft.conflictServerDraft || serverDraft
                          ? `Keep Server Draft (v${
                              localDraft.conflictServerRevision ??
                              localDraft.conflictServerDraft?.draftRevision ??
                              serverDraftRevision
                            })`
                          : `Accept Cleared Server State (v${
                              localDraft.conflictServerRevision ?? serverDraftRevision
                            })`}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => void handleOverwriteWithLocalDraft()}
                      >
                        Overwrite Server with My Offline Draft
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {selected.messages.map((msg) => (
                <article
                  key={msg.messageId}
                  className={`msg-card ${msg.isOutbound ? "outbound" : ""}`}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                      fontSize: 12
                    }}
                  >
                    <strong>
                      {msg.senderName}{" "}
                      <span style={{ fontWeight: 400, color: "var(--ink-muted)" }}>
                        &lt;{msg.senderEmail}&gt;
                      </span>
                    </strong>
                    <span className="mono" style={{ color: "var(--ink-muted)", fontSize: 11 }}>
                      {formatShortTime(msg.sentAt)}
                    </span>
                  </div>
                  <p className="msg-body">{msg.body}</p>
                </article>
              ))}

              {selected.attachments.length > 0 && (
                <div className="panel-subtle" style={{ marginBottom: 12 }}>
                  <div className="section-label">Thread Attachments</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {selected.attachments.map((att) => (
                      <button
                        key={att.attachmentId}
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() =>
                          handleProbeAttachment(activeOperator, att.attachmentId, att.filename)
                        }
                      >
                        <span className="mono">{att.filename}</span>
                        <span style={{ color: "var(--ink-muted)" }}>({att.sizeLabel})</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div style={{ marginTop: 14, marginBottom: 14 }}>
                <div className="section-label">
                  Internal Team Notes ({selected.notes.length} · never sent to guest)
                </div>
                {selected.notes.map((n) => (
                  <div key={n.noteId} className="note-card">
                    <div className="note-meta">
                      <span>
                        {n.authorName}
                        {n.source === "converted_draft" ? " · Converted from offline draft" : ""}
                      </span>
                      <span>{formatShortTime(n.createdAt)}</span>
                    </div>
                    <p className="note-body">{n.body}</p>
                  </div>
                ))}

                <form onSubmit={handleAddNote} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <input
                    type="text"
                    className="text-input"
                    style={{ flex: "1 1 220px" }}
                    placeholder={`Add internal note as ${state.operators[activeOperator].name}…`}
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm" disabled={busy || !noteText.trim()}>
                    Add Note
                  </button>
                </form>
              </div>

              <div className="panel-subtle">
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                    marginBottom: 6
                  }}
                >
                  <label htmlFor="guest-reply-box" className="section-label" style={{ margin: 0 }}>
                    Reply to {selected.senderName} (as {state.operators[activeOperator].name})
                  </label>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {localDraft?.syncState === "conflict" ? (
                      <span className="pill pill-danger">Draft conflict (both preserved)</span>
                    ) : localDraft?.syncState === "pending" ? (
                      <span className="pill pill-amber">
                        Pending local edit (base v{localDraft.baseServerRevision})
                      </span>
                    ) : serverDraft ? (
                      <span className="pill pill-green">Synced v{serverDraft.draftRevision}</span>
                    ) : null}
                    {offlineMode && <span className="pill pill-amber">Offline</span>}
                  </div>
                </div>

                <textarea
                  id="guest-reply-box"
                  className="textarea"
                  placeholder="Write a guest reply…"
                  value={replyText}
                  onChange={(e) => handleReplyChange(e.target.value)}
                />

                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !replyText.trim() || isOwnedByOther}
                    onClick={handleSendReply}
                  >
                    {isOwnedByOther
                      ? `Send Blocked (Owned by ${ownerProfile?.name.split(" ")[0]})`
                      : "Send Reply"}
                  </button>

                  {isOwnedByOther && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={busy || !replyText.trim()}
                      onClick={handleSendReply}
                    >
                      Test Server 409 Block
                    </button>
                  )}

                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy || !replyText.trim()}
                    onClick={() => void handleSaveDraft()}
                  >
                    Save Draft
                  </button>
                </div>
              </div>

              <details className="disclosure">
                <summary>
                  <span className="disclosure-label">Access, attachment ACLs &amp; audit trail</span>
                  <span className="brand-sub">
                    Revocation test · Private mailbox boundary · {selected.auditTrail.length} events
                  </span>
                </summary>
                <div className="disclosure-body">
                  <div className="section-label">Server-Enforced Access &amp; Attachment Checks</div>
                  <div className="actions-row" style={{ marginTop: 0, marginBottom: 10 }}>
                    {selected.threadId === "thr_wdr_4092" && (
                      <>
                        <button
                          type="button"
                          className={devonRevoked ? "btn btn-sm" : "btn btn-danger btn-sm"}
                          disabled={busy}
                          onClick={handleToggleRevokeDevon}
                        >
                          {devonRevoked ? "Restore Devon’s Access" : "Revoke Devon’s Access (as Maya)"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() =>
                            handleProbeAttachment(
                              "devon",
                              "att_itinerary_4092",
                              "reservation-itinerary-WDR-4092.pdf"
                            )
                          }
                        >
                          Probe Shared PDF as Devon
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() =>
                        handleProbeAttachment(
                          "devon",
                          state.privateMailboxAttachmentId,
                          state.privateMailboxAttachmentName
                        )
                      }
                    >
                      Probe Maya’s Private PDF as Devon (Expect 403)
                    </button>
                  </div>

                  {aclProbe && (
                    <div
                      className={`banner ${aclProbe.ok ? "green" : "danger"}`}
                      style={{ marginBottom: 12 }}
                    >
                      <span>
                        <strong className="mono">HTTP {aclProbe.status}</strong> · {aclProbe.label}:{" "}
                        {aclProbe.detail}
                      </span>
                    </div>
                  )}

                  <div className="section-label">Atomic Handoff Audit Trail (SQLite WAL)</div>
                  <div className="table-scroll">
                    <table className="compact-table">
                      <thead>
                        <tr>
                          <th>Action</th>
                          <th>Ver</th>
                          <th>Actor</th>
                          <th>Detail</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selected.auditTrail.map((evt) => (
                          <tr key={evt.eventId}>
                            <td>
                              <span className="pill">{evt.action}</span>
                            </td>
                            <td className="mono">v{evt.claimVersion}</td>
                            <td>{state.operators[evt.actorId]?.name.split(" ")[0] ?? evt.actorId}</td>
                            <td>{evt.detail}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </details>
            </>
          )}
        </section>
      </div>
    </>
  );
};
