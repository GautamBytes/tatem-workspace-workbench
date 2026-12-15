import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OperatorId, SplitId, WorkspaceStateResponse, WorkspaceView } from "../shared/types.js";
import { ApiError, claimThread, fetchWorkspaceState, resetWorkspace, saveDraft, undoRuleApi } from "./api.js";
import { CommandPalette, type PaletteCommand } from "./components/CommandPalette.js";
import { HandoffView } from "./components/HandoffView.js";
import { OutboxView } from "./components/OutboxView.js";
import { RulesView } from "./components/RulesView.js";
import {
  acknowledgeLocalDraft,
  adoptServerDraft,
  clearAllLocalDrafts,
  clearLocalDraft,
  type ConflictServerDraft,
  DEFAULT_WORKSPACE_ID,
  getOrCreateDeviceId,
  getSavedOperator,
  loadAllLocalDrafts,
  loadCachedWorkspaceState,
  markLocalDraftConflict,
  recordPendingLocalDraft,
  saveActiveOperator,
  saveCachedWorkspaceState,
  type StoredLocalDraft
} from "./offlineStorage.js";

export const App: React.FC = () => {
  const deviceId = useMemo(() => getOrCreateDeviceId(), []);
  const [activeOperator, setActiveOperatorState] = useState<OperatorId>(() => getSavedOperator());
  const [resetId, setResetId] = useState(0);
  const requestId = useRef(0);
  const [activeView, setActiveView] = useState<WorkspaceView>("handoffs");
  const [activeSplit, setActiveSplit] = useState<SplitId>("important");
  const [selectedThreadId, setSelectedThreadId] = useState<string>("thr_wdr_4092");
  const [offlineMode, setOfflineMode] = useState(false);
  const [apiUnreachable, setApiUnreachable] = useState(false);
  const [workspaceId, setWorkspaceId] = useState<string>(DEFAULT_WORKSPACE_ID);
  const [localDrafts, setLocalDrafts] = useState<Record<string, StoredLocalDraft>>(() =>
    loadAllLocalDrafts(DEFAULT_WORKSPACE_ID, getOrCreateDeviceId())
  );
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [state, setState] = useState<WorkspaceStateResponse | null>(() =>
    loadCachedWorkspaceState(DEFAULT_WORKSPACE_ID, getOrCreateDeviceId(), getSavedOperator())
  );
  const [banner, setBanner] = useState<{ tone: "green" | "amber" | "danger"; text: string } | null>(null);

  const setActiveOperator = useCallback((next: OperatorId | ((prev: OperatorId) => OperatorId)) => {
    setActiveOperatorState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      saveActiveOperator(resolved);
      return resolved;
    });
  }, []);

  const refreshLocalDrafts = useCallback(
    (wsId: string) => {
      setLocalDrafts(loadAllLocalDrafts(wsId, deviceId));
    },
    [deviceId]
  );

  /**
   * Reconciles already-acknowledged ("synced") local drafts against fresher server revisions
   * (e.g., when Device B saved Draft B while Device A had no pending edits).
   * NEVER overwrites or deletes "pending" or "conflict" drafts!
   */
  const reconcileSyncedDraftsWithServer = useCallback(
    (data: WorkspaceStateResponse) => {
      const currentStored = loadAllLocalDrafts(data.workspaceId, deviceId);
      for (const thread of data.threads) {
        const serverDraft = thread.drafts[data.activeOperator];
        const key = `${thread.threadId}:${data.activeOperator}`;
        const local = currentStored[key];

        if (local && local.syncState === "synced") {
          if (!serverDraft) {
            // Draft was sent or converted to note on another device; no local pending edit exists
            clearLocalDraft(data.workspaceId, deviceId, data.activeOperator, thread.threadId);
          } else if (
            serverDraft.draftRevision > local.baseServerRevision ||
            serverDraft.body !== local.body
          ) {
            // Adopt newer server draft B cleanly without ever re-uploading stale Draft A!
            adoptServerDraft(
              data.workspaceId,
              deviceId,
              data.activeOperator,
              thread.threadId,
              serverDraft.body,
              serverDraft.draftRevision
            );
          }
        }
      }
      refreshLocalDrafts(data.workspaceId);
    },
    [deviceId, refreshLocalDrafts]
  );

  const handleRecordPendingDraft = useCallback(
    (threadId: string, operatorId: OperatorId, body: string, baseServerRevision: number) => {
      recordPendingLocalDraft(workspaceId, deviceId, operatorId, threadId, body, baseServerRevision);
      refreshLocalDrafts(workspaceId);
    },
    [deviceId, refreshLocalDrafts, workspaceId]
  );

  const handleAcknowledgeDraft = useCallback(
    (threadId: string, operatorId: OperatorId, ackedSeq: number, serverDraftRevision: number) => {
      acknowledgeLocalDraft(workspaceId, deviceId, operatorId, threadId, ackedSeq, serverDraftRevision);
      refreshLocalDrafts(workspaceId);
    },
    [deviceId, refreshLocalDrafts, workspaceId]
  );

  const handleMarkDraftConflict = useCallback(
    (
      threadId: string,
      operatorId: OperatorId,
      serverDraft: ConflictServerDraft | null,
      currentServerRevision?: number | null
    ) => {
      markLocalDraftConflict(workspaceId, deviceId, operatorId, threadId, serverDraft, currentServerRevision);
      refreshLocalDrafts(workspaceId);
    },
    [deviceId, refreshLocalDrafts, workspaceId]
  );

  const handleAdoptServerDraft = useCallback(
    (threadId: string, operatorId: OperatorId, body: string, serverDraftRevision: number) => {
      adoptServerDraft(workspaceId, deviceId, operatorId, threadId, body, serverDraftRevision);
      refreshLocalDrafts(workspaceId);
    },
    [deviceId, refreshLocalDrafts, workspaceId]
  );

  const handleClearLocalDraft = useCallback(
    (threadId: string, operatorId: OperatorId) => {
      clearLocalDraft(workspaceId, deviceId, operatorId, threadId);
      refreshLocalDrafts(workspaceId);
    },
    [deviceId, refreshLocalDrafts, workspaceId]
  );

  const loadState = useCallback(
    async (op: OperatorId): Promise<WorkspaceStateResponse | null> => {
      const token = ++requestId.current;
      try {
        const data = await fetchWorkspaceState(op);
        if (token !== requestId.current) return null;
        setWorkspaceId(data.workspaceId);
        setState(data);
        setApiUnreachable(false);
        saveCachedWorkspaceState(data.workspaceId, deviceId, op, data);
        reconcileSyncedDraftsWithServer(data);
        return data;
      } catch {
        if (token !== requestId.current) return null;
        setApiUnreachable(true);
        setOfflineMode(true);
        const cached = loadCachedWorkspaceState(workspaceId, deviceId, op);
        setState(cached);
        refreshLocalDrafts(workspaceId);
        setBanner({
          tone: "amber",
          text: "API unreachable — restored cached workspace and unsynced browser drafts locally."
        });
        return null;
      }
    },
    [deviceId, reconcileSyncedDraftsWithServer, refreshLocalDrafts, workspaceId]
  );

  useEffect(() => {
    void loadState(activeOperator);
  }, [activeOperator, loadState]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const handleStateUpdate = useCallback(
    (next: WorkspaceStateResponse) => {
      if (next.activeOperator !== activeOperator) { void loadState(activeOperator); return; }
      setState(next);
      setWorkspaceId(next.workspaceId);
      setApiUnreachable(false);
      saveCachedWorkspaceState(next.workspaceId, deviceId, next.activeOperator, next);
      reconcileSyncedDraftsWithServer(next);
    },
    [activeOperator, deviceId, reconcileSyncedDraftsWithServer, loadState]
  );

  /**
   * Reconnect flow:
   * 1. Fetch authoritative live state first (updating synced drafts to any newer server revision!).
   * 2. Upload ONLY drafts whose syncState === "pending" (NEVER re-upload already-synced drafts!).
   * 3. Use atomic expectedDraftRevision CAS: on 409 DRAFT_CONFLICT, preserve BOTH local & server versions!
   * 4. On network failure or 403 ACCESS_REVOKED, preserve pending local draft untouched!
   */
  const handleToggleOffline = async (nextOffline: boolean) => {
    if (!nextOffline) {
      const freshState = await loadState(activeOperator);
      if (!freshState) return;
      setOfflineMode(false);

      const stored = loadAllLocalDrafts(freshState.workspaceId, deviceId);
      let syncedCount = 0;
      let conflictCount = 0;
      let failedCount = 0;

      for (const item of Object.values(stored)) {
        if (item.operatorId !== activeOperator) continue;
        // CRITICAL: Never re-upload already-acknowledged ("synced") or unresolved ("conflict") drafts!
        if (item.syncState !== "pending" || !item.body.trim()) continue;

        const sentSeq = item.localEditSeq;
        try {
          const res = await saveDraft(
            item.operatorId,
            item.threadId,
            item.body,
            true,
            item.baseServerRevision
          );
          acknowledgeLocalDraft(
            freshState.workspaceId,
            deviceId,
            item.operatorId,
            item.threadId,
            sentSeq,
            res.draftRevision
          );
          syncedCount += 1;
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.code === "DRAFT_CONFLICT") {
            const serverDraft = (err.details.serverDraft ?? null) as ConflictServerDraft | null;
            const currentServerRev =
              typeof err.details.currentDraftRevision === "number"
                ? err.details.currentDraftRevision
                : (serverDraft?.draftRevision ?? null);
            markLocalDraftConflict(
              freshState.workspaceId,
              deviceId,
              item.operatorId,
              item.threadId,
              serverDraft,
              currentServerRev
            );
            conflictCount += 1;
          } else {
            // Preserve pending text intact on failed sync or 403 access revocation
            failedCount += 1;
          }
        }
      }

      await loadState(activeOperator);

      if (conflictCount > 0) {
        setBanner({
          tone: "amber",
          text: `Draft sync conflict detected on ${conflictCount} thread(s): another device saved a newer draft. Both versions were preserved — review and resolve below.`
        });
      } else if (failedCount > 0) {
        setBanner({
          tone: "amber",
          text: `Reconnected — ${failedCount} pending local draft(s) could not sync (e.g. access revoked) and remain preserved in browser storage.`
        });
      } else if (syncedCount > 0) {
        setBanner({
          tone: "green",
          text: `${freshState.operators[activeOperator].name} reconnected — synced ${syncedCount} pending offline draft(s) and refreshed live ownership.`
        });
      } else {
        setBanner({
          tone: "green",
          text: `${freshState.operators[activeOperator].name} reconnected — refreshed live ownership & latest drafts from server (0 stale overwrites).`
        });
      }
    } else {
      setOfflineMode(true);
      setBanner({
        tone: "amber",
        text: `${state?.operators[activeOperator].name ?? activeOperator} is offline. Pending edits persist in browser storage across reloads.`
      });
    }
  };

  const handleReset = async () => {
    try {
      ++requestId.current;
      const res = await resetWorkspace("maya");
      saveActiveOperator("maya");
      setActiveOperatorState("maya");
      setActiveView("handoffs");
      setResetId((n) => n + 1);
      window.scrollTo(0, 0);
      clearAllLocalDrafts(workspaceId, deviceId);
      setLocalDrafts({});
      setOfflineMode(false);
      setApiUnreachable(false);
      setActiveSplit("important");
      setSelectedThreadId("thr_wdr_4092");
      setState(res.state);
      saveCachedWorkspaceState(res.state.workspaceId,deviceId,"maya",res.state);
      setBanner(null);
    } catch (err) {
      setBanner({ tone: "danger", text: err instanceof Error ? err.message : "Reset failed" });
    }
  };

  const switchView = (next: WorkspaceView) => {
    setBanner(null);
    setActiveView(next);
    window.scrollTo(0, 0);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || e.repeat) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (paletteOpen) return;

      if (e.key === "1") switchView("handoffs");
      else if (e.key === "2") switchView("outbox");
      else if (e.key === "3") switchView("rules");
      else if (e.key.toLowerCase() === "m") {
        setTheme((t) => (t === "light" ? "dark" : "light"));
      } else if (e.key.toLowerCase() === "a" && activeView === "handoffs" && state && !offlineMode) {
        const thread = state.threads.find((t) => t.threadId === selectedThreadId);
        if (thread && !thread.share.ownerId) {
          void claimThread(activeOperator, thread.threadId, thread.share.claimVersion)
            .then((res) => {
              handleStateUpdate(res.state);
              setBanner({ tone: "green", text: "Claimed reply ownership via keyboard (A)." });
            })
            .catch((err) => {
              setBanner({ tone: "danger", text: err instanceof Error ? err.message : "Claim failed" });
            });
        }
      } else if (e.key.toLowerCase() === "z" && !offlineMode && !apiUnreachable && state?.canUndoRule) {
        void undoRuleApi(activeOperator)
          .then((res) => {
            handleStateUpdate(res.state);
            setBanner({ tone: "amber", text: res.message });
          })
          .catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeOperator,
    activeView,
    apiUnreachable,
    handleStateUpdate,
    offlineMode,
    paletteOpen,
    selectedThreadId,
    state
  ]);

  const paletteCommands: PaletteCommand[] = [
    {
      id: "view-handoffs",
      section: "Views",
      label: "Open Shared Handoffs (Split Inbox)",
      shortcut: "1",
      run: () => switchView("handoffs")
    },
    {
      id: "view-outbox",
      section: "Views",
      label: "Open Reliable Outbox (Send Later)",
      shortcut: "2",
      run: () => switchView("outbox")
    },
    {
      id: "view-rules",
      section: "Views",
      label: "Open Inbox Rules with Preview",
      shortcut: "3",
      run: () => switchView("rules")
    },
    {
      id: "switch-op",
      section: "Operators",
      label: `Switch operator to ${activeOperator === "maya" ? "Devon Brooks" : "Maya Lin"}`,
      run: () => setActiveOperator((op) => (op === "maya" ? "devon" : "maya"))
    },
    {
      id: "toggle-offline",
      section: "Sync",
      label: offlineMode ? "Reconnect active operator (Online)" : "Go Offline (preserve local drafts)",
      run: () => void handleToggleOffline(!offlineMode)
    },
    {
      id: "split-important",
      section: "Splits",
      label: "Jump to Important split",
      run: () => {
        switchView("handoffs");
        setActiveSplit("important");
      }
    },
    {
      id: "split-finance",
      section: "Splits",
      label: "Jump to Finance split",
      run: () => {
        switchView("handoffs");
        setActiveSplit("finance");
      }
    },
    {
      id: "toggle-theme",
      section: "Appearance",
      label: `Switch to ${theme === "light" ? "Dark" : "Light"} mode`,
      shortcut: "M",
      run: () => setTheme((t) => (t === "light" ? "dark" : "light"))
    },
    {
      id: "reset-demo",
      section: "System",
      label: "Reset synthetic SQLite demo state",
      run: () => void handleReset()
    }
  ];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-wrap">
            <svg
              viewBox="0 0 28 28"
              width="27"
              height="27"
              stroke="currentColor"
              strokeWidth="3.3"
              aria-hidden="true"
            >
              {[0, 30, 60, 90, 120, 150].map((angle) => (
                <path key={angle} transform={`rotate(${angle} 14 14)`} d="M14 1v26" />
              ))}
            </svg>
            <div className="brand-name">tatem</div>
            <span className="brand-sub">Local workspace</span>
          </div>
          <div className="topbar-controls">
            <div className="seg-control" role="group" aria-label="Active operator">
              <button
                type="button"
                className={`seg-btn ${activeOperator === "maya" ? "active" : ""}`}
                onClick={() => setActiveOperator("maya")}
              >
                Maya (Lead)
              </button>
              <button
                type="button"
                className={`seg-btn ${activeOperator === "devon" ? "active" : ""}`}
                onClick={() => setActiveOperator("devon")}
              >
                Devon (Ops)
              </button>
            </div>

            <button
              type="button"
              className={`btn btn-sm ${offlineMode || apiUnreachable ? "btn-amber" : ""}`}
              onClick={() => void handleToggleOffline(!offlineMode)}
            >
              <span className={`status-dot ${offlineMode || apiUnreachable ? "offline" : ""}`} />
              {apiUnreachable ? "Reconnect" : offlineMode ? "Offline" : "Online"}
            </button>

            <button type="button" className="btn btn-sm" onClick={() => setPaletteOpen(true)}>
              Commands <span className="kbd">⌘K</span>
            </button>

            <button
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              aria-label="Toggle color mode"
            >
              {theme === "light" ? "Dark" : "Light"}
            </button>

            <button type="button" className="btn btn-quiet btn-sm" onClick={() => void handleReset()}>
              Reset demo
            </button>
          </div>
        </div>
      </header>

      <nav className="view-tabs" aria-label="Workbench workflows">
        <div className="view-tabs-inner">
          <div className="tab-group">
            <button
              type="button"
              className={`tab-btn ${activeView === "handoffs" ? "active" : ""}`}
              data-testid="tab-handoffs"
              aria-current={activeView === "handoffs" ? "page" : undefined}
              onClick={() => switchView("handoffs")}
            >
              Handoffs
            </button>
            <button
              type="button"
              className={`tab-btn ${activeView === "outbox" ? "active" : ""}`}
              data-testid="tab-outbox"
              aria-current={activeView === "outbox" ? "page" : undefined}
              onClick={() => switchView("outbox")}
            >
              Outbox
              {state && state.stats.pendingOutboxCount > 0 && (
                <span className="pill">{state.stats.pendingOutboxCount}</span>
              )}
            </button>
            <button
              type="button"
              className={`tab-btn ${activeView === "rules" ? "active" : ""}`}
              data-testid="tab-rules"
              aria-current={activeView === "rules" ? "page" : undefined}
              onClick={() => switchView("rules")}
            >
              Rules
            </button>
          </div>

          <span className="brand-sub mono">
            {state
              ? `${state.threads.length} threads visible to ${state.operators[activeOperator].name.split(" ")[0]}`
              : "Loading…"}
          </span>
        </div>
      </nav>

      <main className="workspace-body" key={resetId}>
        {banner && (
          <div className={`banner ${banner.tone}`} role="status">
            <span>{banner.text}</span>
            <button type="button" className="btn btn-quiet btn-sm" onClick={() => setBanner(null)}>
              Dismiss
            </button>
          </div>
        )}

        {!state ? (
          <div className="panel" style={{ color: "var(--ink-muted)" }}>
            Loading local SQLite workspace…
          </div>
        ) : activeView === "handoffs" ? (
          <HandoffView
            state={state}
            activeOperator={activeOperator}
            activeSplit={activeSplit}
            selectedThreadId={selectedThreadId}
            offlineMode={offlineMode || apiUnreachable}
            localDrafts={localDrafts}
            onSelectSplit={setActiveSplit}
            onSelectThread={setSelectedThreadId}
            onSwitchOperator={(op) => setActiveOperator(op)}
            onToggleOffline={(next) => void handleToggleOffline(next)}
            onRecordPendingDraft={handleRecordPendingDraft}
            onAcknowledgeDraft={handleAcknowledgeDraft}
            onMarkDraftConflict={handleMarkDraftConflict}
            onAdoptServerDraft={handleAdoptServerDraft}
            onClearLocalDraft={handleClearLocalDraft}
            onStateChange={handleStateUpdate}
            onBanner={setBanner}
          />
        ) : activeView === "outbox" ? (
          <OutboxView
            state={state}
            activeOperator={activeOperator}
            onStateChange={handleStateUpdate}
            onBanner={setBanner}
          />
        ) : (
          <RulesView
            state={state}
            activeOperator={activeOperator}
            onStateChange={handleStateUpdate}
            onBanner={setBanner}
          />
        )}
        <small className="brand-sub">
          Independent prototype · Local drafts, synthetic guests and a simulated email provider
        </small>
      </main>

      <CommandPalette open={paletteOpen} commands={paletteCommands} onClose={() => setPaletteOpen(false)} />
    </div>
  );
};
