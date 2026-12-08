import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  OperatorId,
  RulePreviewResult,
  WorkspaceStateResponse
} from "../../shared/types.js";
import { ApiError, applyRuleApi, previewRuleApi, undoRuleApi } from "../api.js";

interface Props {
  state: WorkspaceStateResponse;
  activeOperator: OperatorId;
  onStateChange: (next: WorkspaceStateResponse) => void;
  onBanner: (banner: { tone: "green" | "amber" | "danger"; text: string } | null) => void;
}

const BROAD_RULE = "Put receipts and invoices in Finance";
const SAFE_RULE = "Put receipts in Finance, but keep overdue invoices in Important";

export const RulesView: React.FC<Props> = ({
  state,
  activeOperator,
  onStateChange,
  onBanner
}) => {
  const [ruleText, setRuleText] = useState(BROAD_RULE);
  const [preview, setPreview] = useState<RulePreviewResult | null>(null);
  const [previewStaleReason, setPreviewStaleReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Monotonic sequence ID to ignore late preview responses for older editor contents
  const previewSeqRef = useRef(0);
  const mailboxSignature = state.threads
    .map((t) => `${t.threadId}:${t.split}:${t.splitRevision}`)
    .join("|");
  const lastPreviewedMailboxRef = useRef<string | null>(null);

  const runPreview = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) {
        setPreview(null);
        return;
      }
      const seq = ++previewSeqRef.current;
      setBusy(true);
      setPreviewStaleReason(null);
      try {
        const res = await previewRuleApi(activeOperator, trimmed);
        // Bug 3 fix: strictly ignore late responses for older editor edits
        if (seq !== previewSeqRef.current) return;
        setPreview(res.preview);
        lastPreviewedMailboxRef.current = mailboxSignature;
      } catch (err) {
        if (seq !== previewSeqRef.current) return;
        onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Preview failed" });
      } finally {
        if (seq === previewSeqRef.current) {
          setBusy(false);
        }
      }
    },
    [activeOperator, mailboxSignature, onBanner]
  );

  // Initial preview on mount only
  useEffect(() => {
    void runPreview(BROAD_RULE);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Invalidate reviewed preview if mailbox splits change underneath
  useEffect(() => {
    if (
      preview &&
      lastPreviewedMailboxRef.current &&
      lastPreviewedMailboxRef.current !== mailboxSignature
    ) {
      setPreview(null);
      setPreviewStaleReason(
        "Mailbox splits changed since your last preview. Click Preview Impact to review the updated plan."
      );
    }
  }, [mailboxSignature, preview]);

  const handleEditorChange = (nextText: string) => {
    setRuleText(nextText);
    // Bug 3 fix: invalidate preview & disable Apply IMMEDIATELY on any editor change!
    previewSeqRef.current += 1;
    setPreview(null);
    setBusy(false);
    setPreviewStaleReason("Rule edited — click Preview Impact to review updated moves before applying.");
  };

  const handleApply = async () => {
    if (!preview || preview.ast.plainEnglish.trim() !== ruleText.trim()) return;
    setBusy(true);
    try {
      const res = await applyRuleApi(activeOperator, ruleText, preview.planHash, preview.ast);
      onStateChange(res.state);
      setPreview(null);
      setPreviewStaleReason(null);
      onBanner({ tone: "green", text: res.message });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setPreview(null);
        setPreviewStaleReason(err.message);
        onBanner({ tone: "amber", text: `[409 ${err.code}] ${err.message}` });
      } else {
        onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Apply failed" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = async () => {
    setBusy(true);
    try {
      const res = await undoRuleApi(activeOperator);
      onStateChange(res.state);
      onBanner({ tone: res.skippedCount > 0 ? "amber" : "green", text: res.message });
    } catch (err) {
      onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Undo failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleSelectPreset = (nextText: string) => {
    setRuleText(nextText);
    void runPreview(nextText);
  };

  const canApply = Boolean(
    !busy &&
      preview &&
      preview.movedThreads.length > 0 &&
      preview.ast.plainEnglish.trim() === ruleText.trim()
  );

  return (
    <>
      <div className="view-header">
        <div>
          <h1 className="view-title">Inbox Rules with Preview · Local &lt;50ms Engine</h1>
          <p className="view-sub">
            Compile a plain-language split rule locally, review exact moves before applying, block
            stale plans automatically, and undo safely without overwriting later manual moves.
          </p>
        </div>

        {state.canUndoRule && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={handleUndo}>
            Undo Last Rule <span className="kbd">Z</span>
          </button>
        )}
      </div>

      <div className="two-col">
        {/* Left: Plain-Language Rule Prompt */}
        <section className="panel" aria-label="Rule editor">
          <label htmlFor="rule-prompt-input" className="section-label">
            Plain-language split rule
          </label>
          <textarea
            id="rule-prompt-input"
            className="textarea mono-box"
            value={ruleText}
            onChange={(e) => handleEditorChange(e.target.value)}
            placeholder="e.g., Put receipts in Finance, but keep overdue invoices in Important"
          />

          <div className="actions-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || !ruleText.trim()}
              onClick={() => void runPreview(ruleText)}
            >
              Preview Impact
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => handleSelectPreset(SAFE_RULE)}
            >
              + Keep overdue invoices in Important
            </button>
            <button
              type="button"
              className="btn btn-quiet btn-sm"
              disabled={busy}
              onClick={() => handleSelectPreset(BROAD_RULE)}
            >
              Broad rule (no exception)
            </button>
          </div>

          {preview ? (
            <div className="panel-subtle" style={{ marginTop: 16 }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  flexWrap: "wrap",
                  marginBottom: 8
                }}
              >
                <span className="section-label" style={{ margin: 0 }}>
                  Reviewed Compiled Rule · plan {preview.planHash}
                </span>
                <span className="pill pill-green">
                  Local eval: {preview.evalTimeMs.toFixed(2)} ms (&lt;50ms)
                </span>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
                {preview.ast.matchPredicates.map((p) => (
                  <div key={p.id}>
                    <span className="pill pill-blue" style={{ marginRight: 6 }}>
                      ROUTE
                    </span>
                    <span>{p.label}</span>
                  </div>
                ))}
                {preview.ast.exceptionPredicates.length > 0 ? (
                  preview.ast.exceptionPredicates.map((p) => (
                    <div key={p.id}>
                      <span className="pill pill-green" style={{ marginRight: 6 }}>
                        EXCEPTION
                      </span>
                      <span>{p.label}</span>
                    </div>
                  ))
                ) : (
                  <div style={{ color: "var(--amber-ink)" }}>
                    No exception predicate active — urgent invoices may move out of Important.
                  </div>
                )}
                <div className="brand-sub" style={{ marginTop: 4 }}>
                  {preview.ast.precedenceNote}
                </div>
              </div>
            </div>
          ) : (
            <div className="banner amber" style={{ marginTop: 16 }}>
              <span>
                {previewStaleReason ?? "Click Preview Impact to evaluate this rule locally."}
              </span>
            </div>
          )}
        </section>

        {/* Right: Dry-Run Preview Results */}
        <section className="panel" aria-label="Rule impact preview">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 12,
              flexWrap: "wrap",
              paddingBottom: 14,
              borderBottom: "1px solid var(--border-hairline)",
              marginBottom: 14
            }}
          >
            <div>
              <div className="section-label" style={{ marginBottom: 4 }}>
                {preview ? "Dry-run preview · Nothing moved yet" : "Preview required before apply"}
              </div>
              <h2 className="view-title" style={{ fontSize: 17 }}>
                {preview
                  ? `${preview.movedThreads.length} move to ${
                      preview.ast.targetSplit.charAt(0).toUpperCase() +
                      preview.ast.targetSplit.slice(1)
                    } · ${preview.protectedThreads.length} protected in ${
                      preview.ast.fallbackKeepSplit.charAt(0).toUpperCase() +
                      preview.ast.fallbackKeepSplit.slice(1)
                    }`
                  : "Preview invalidated — run Preview Impact"}
              </h2>
              <div className="brand-sub" style={{ marginTop: 3 }}>
                {preview
                  ? `Evaluated locally in ${preview.evalTimeMs.toFixed(2)} ms · plan ${preview.planHash} · ${preview.unchangedCount} other thread(s) untouched.`
                  : previewStaleReason ?? "Apply stays disabled until the current rule text is previewed."}
              </div>
            </div>

            <button
              type="button"
              className="btn btn-primary"
              disabled={!canApply}
              onClick={handleApply}
            >
              {preview ? `Apply Rule (${preview.movedThreads.length})` : "Apply Rule (Preview Required)"}
            </button>
          </div>

          {preview ? (
            <>
              {preview.warning && (
                <div className="banner amber" style={{ marginBottom: 14 }}>
                  <span>{preview.warning}</span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => handleSelectPreset(SAFE_RULE)}
                  >
                    Add Overdue Exception
                  </button>
                </div>
              )}

              <div className="equal-two-col">
                <div>
                  <div className="section-label">Will Move ({preview.movedThreads.length})</div>
                  {preview.movedThreads.length === 0 ? (
                    <div className="panel-subtle" style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                      No threads pending movement (already in target split or rule applied).
                    </div>
                  ) : (
                    preview.movedThreads.map((m) => (
                      <div key={m.threadId} className="panel-subtle" style={{ marginBottom: 8 }}>
                        <div className="row-head">
                          <strong style={{ fontSize: 12.5 }}>{m.senderName}</strong>
                          <span
                            className={`pill ${
                              /overdue|urgent/i.test(m.subject) ? "pill-danger" : "pill-blue"
                            }`}
                          >
                            {m.fromSplit} → {m.toSplit}
                          </span>
                        </div>
                        <div style={{ fontSize: 12.5, fontWeight: 500, marginTop: 4 }}>
                          {m.subject}
                        </div>
                        <div className="brand-sub" style={{ marginTop: 4 }}>
                          {m.reason}
                        </div>
                      </div>
                    ))
                  )}
                </div>

                <div>
                  <div className="section-label">
                    Protected by Exception ({preview.protectedThreads.length})
                  </div>
                  {preview.protectedThreads.length === 0 ? (
                    <div className="panel-subtle" style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                      No exceptions triggered yet. Add an overdue exception to protect urgent
                      payment requests in Important.
                    </div>
                  ) : (
                    preview.protectedThreads.map((p) => (
                      <div
                        key={p.threadId}
                        className="panel-subtle"
                        style={{
                          marginBottom: 8,
                          background: "var(--green-bg)",
                          borderColor: "var(--green-border)"
                        }}
                      >
                        <div className="row-head">
                          <strong style={{ fontSize: 12.5 }}>{p.senderName}</strong>
                          <span className="pill pill-green">Stays in {p.toSplit}</span>
                        </div>
                        <div style={{ fontSize: 12.5, fontWeight: 500, marginTop: 4 }}>
                          {p.subject}
                        </div>
                        <div className="brand-sub" style={{ marginTop: 4, color: "var(--green-ink)" }}>
                          {p.reason}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="panel-subtle" style={{ fontSize: 13, color: "var(--ink-secondary)" }}>
              Click <strong>Preview Impact</strong> on the left to inspect which threads will move
              and unlock <strong>Apply Rule</strong>.
            </div>
          )}

          <details className="disclosure" open={state.savedRules.length > 0}>
            <summary>
              <span className="disclosure-label">Compiled AST &amp; rule revisions</span>
              <span className="brand-sub">
                {state.savedRules.length} revision(s) in SQLite WAL
              </span>
            </summary>
            <div className="disclosure-body">
              {preview && <pre className="pre-code">{JSON.stringify(preview.ast, null, 2)}</pre>}
              {state.savedRules.length > 0 && (
                <div className="table-scroll" style={{ marginTop: preview ? 10 : 0 }}>
                  <table className="compact-table">
                    <thead>
                      <tr>
                        <th>Rev</th>
                        <th>Rule</th>
                        <th>Moved / Kept</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {state.savedRules.map((r) => (
                        <tr key={r.ruleId}>
                          <td className="mono">v{r.revision}</td>
                          <td>{r.ast.plainEnglish}</td>
                          <td className="mono">
                            {r.movedCount} / {r.protectedCount}
                          </td>
                          <td>
                            <span
                              className={`pill ${
                                r.undoneAt
                                  ? "pill-amber"
                                  : r.legacyUnsafeUndo
                                    ? "pill-blue"
                                    : "pill-green"
                              }`}
                            >
                              {r.undoneAt
                                ? `Undone (${r.restoredCount ?? 0} restored, ${r.skippedCount ?? 0} skipped)`
                                : r.legacyUnsafeUndo
                                  ? "Legacy (pre-upgrade · undo locked)"
                                  : "Active"}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </details>
        </section>
      </div>
    </>
  );
};
