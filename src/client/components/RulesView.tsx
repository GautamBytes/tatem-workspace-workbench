import React, { useEffect, useRef, useState } from "react";
import type { OperatorId, RulePreviewResult, WorkspaceStateResponse } from "../../shared/types.js";
import { ApiError, applyRuleApi, previewRuleApi, undoRuleApi } from "../api.js";
import "./rules.css";

interface Props {
  state: WorkspaceStateResponse;
  activeOperator: OperatorId;
  onStateChange: (next: WorkspaceStateResponse) => void;
  onBanner: (banner: { tone: "green" | "amber" | "danger"; text: string } | null) => void;
}

const broad = "Put receipts and invoices in Finance";
const exception = ", but keep overdue invoices in Important";
function signature(state: WorkspaceStateResponse) {
  return JSON.stringify([
    state.activeOperator,
    state.threads.map((t) => [t.threadId, t.split, t.splitRevision])
  ]);
}
type Plan = { signature: string; result: RulePreviewResult; phase: "preview" | "applied" };

export const RulesView: React.FC<Props> = ({ state, activeOperator, onStateChange, onBanner }) => {
  const [text, setText] = useState(broad);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const current = signature(state);
  const seq = useRef(0);
  const valid =
    plan?.signature === current &&
    plan.result.ast.plainEnglish.trim() === text.trim() &&
    activeOperator === state.activeOperator;
  const preview = valid ? plan.result : null;
  const applied = valid && plan.phase === "applied";
  const locked = busy || activeOperator !== state.activeOperator;
  const moves = preview?.movedThreads ?? [];
  const protectedRows = preview?.protectedThreads ?? [];
  const rows = [...protectedRows, ...moves].sort(
    (a, b) => Number(/overdue|urgent/i.test(b.subject)) - Number(/overdue|urgent/i.test(a.subject))
  );

  function edit(value: string) {
    seq.current++;
    setText(value);
    setPlan(null);
    setNotice("");
    setBusy(false);
    onBanner(null);
  }
  async function inspect(value: string) {
    edit(value);
    if (!value.trim()) return;
    const stamp = seq.current;
    setBusy(true);
    try {
      const response = await previewRuleApi(activeOperator, value.trim());
      if (stamp === seq.current) setPlan({ signature: current, result: response.preview, phase: "preview" });
    } catch (error) {
      if (stamp === seq.current)
        setNotice(error instanceof Error ? error.message : "Could not check the rule.");
    } finally {
      if (stamp === seq.current) setBusy(false);
    }
  }
  useEffect(() => {
    if (activeOperator === state.activeOperator) void inspect(text);
    return () => {
      seq.current++;
    };
  }, [activeOperator, state.activeOperator]);

  async function save(undo: boolean) {
    if (locked) return;
    const stamp = ++seq.current;
    onBanner(null);
    setBusy(true);
    try {
      if (undo) {
        const res = await undoRuleApi(activeOperator);
        if (seq.current !== stamp) return;
        setPlan(null);
        onStateChange(res.state);
        setNotice(res.message);
      } else if (preview && !applied && moves.length) {
        const res = await applyRuleApi(activeOperator, text.trim(), preview.planHash, preview.ast);
        if (seq.current !== stamp) return;
        setPlan({ signature: signature(res.state), result: res.preview, phase: "applied" });
        onStateChange(res.state);
      }
    } catch (err) {
      if (seq.current !== stamp) return;
      setPlan(null);
      setNotice(
        err instanceof ApiError && err.status === 409
          ? "The inbox changed. Preview again before applying."
          : err instanceof Error
            ? err.message
            : "Could not update routing."
      );
    } finally {
      if (seq.current === stamp) setBusy(false);
    }
  }
  return (
    <section className="trules">
      <div className="view-header">
        <div>
          <h1 className="view-title">Inbox rules</h1>
          <p className="view-sub">See where each message will go before moving it.</p>
        </div>
        <div className="tr-actions">
          {state.canUndoRule && (
            <button className="btn" disabled={locked} onClick={() => void save(true)}>
              Undo last rule <span className="kbd">Z</span>
            </button>
          )}
          <button
            className="btn btn-primary"
            disabled={locked || !moves.length || applied}
            onClick={() => void save(false)}
          >
            {applied ? "Applied" : "Apply rule"}
          </button>
        </div>
      </div>
      <div className="tr-layout">
        <section className="panel tr-edit" aria-label="Rule editor">
          <label htmlFor="rule-prompt-input">Routing instruction</label>
          <textarea
            id="rule-prompt-input"
            rows={3}
            readOnly={locked}
            value={text}
            onChange={(e) => edit(e.target.value)}
            placeholder="Put receipts in Finance"
          />
          <div className="tr-actions">
            <button className="btn" disabled={locked || !text.trim()} onClick={() => void inspect(text)}>
              Preview changes
            </button>
            <button className="btn btn-quiet" disabled={locked} onClick={() => void inspect(broad)}>
              {text.endsWith(exception) ? "Remove exception" : "Reset rule"}
            </button>
          </div>
          <div
            className="tr-hint"
            data-tone={protectedRows.length ? "safe" : preview?.warning ? "risk" : "neutral"}
          >
            <strong>
              {protectedRows.length
                ? "Exception takes priority"
                : preview?.warning
                  ? "An urgent email would move"
                  : "Protect urgent invoices"}
            </strong>
            <p>
              {protectedRows.length
                ? "These messages keep their current split, even if the routing rule matches."
                : preview?.warning
                  ? "The overdue invoice needs a response. Keep it visible in Important."
                  : "Use an exception to keep overdue invoices in Important."}
            </p>
            {!text.endsWith(exception) && (
              <button
                className="btn"
                disabled={locked || !text.trim() || applied}
                onClick={() => void inspect(text.trim() + exception)}
              >
                Keep overdue invoices in Important
              </button>
            )}
          </div>
        </section>
        <section className="panel tr-preview" id="rule-impact" aria-live="polite">
          {preview ? (
            <>
              <div className="tr-summary">
                <span>{applied ? "Applied to inbox" : "Preview · No changes yet"}</span>
                <strong>
                  {moves.length} {applied ? "moved" : "to move"} · {protectedRows.length} protected
                </strong>
              </div>
              <div className="tr-list">
                <div className="tr-route tr-label">
                  <span>Message</span>
                  <span>Before</span>
                  <span />
                  <span>After</span>
                </div>
                {rows.map((r) => {
                  const keep = r.outcome === "PROTECTED_BY_EXCEPTION";
                  const highlight = keep
                    ? "safe"
                    : /overdue|urgent|action required/i.test(r.subject)
                      ? "risk"
                      : "normal";
                  return (
                    <details key={r.threadId} data-tone={highlight}>
                      <summary className="tr-route">
                        <span>
                          <b>{r.senderName}</b>
                          <small>{r.subject}</small>
                        </span>
                        <span>{r.fromSplit}</span>
                        <span>{keep ? "=" : "→"}</span>
                        <span>{keep ? r.fromSplit : r.toSplit}</span>
                      </summary>
                      <p>{r.reason}</p>
                    </details>
                  );
                })}
                {!rows.length && <p>No messages would change split.</p>}
              </div>
              <div className="tr-foot">
                {preview.unchangedCount} other threads unchanged · {preview.evalTimeMs.toFixed(2)} ms local
                evaluation
              </div>
            </>
          ) : (
            <div className="tr-empty">
              <h2>
                {busy ? "Checking the mailbox…" : notice || (plan ? "Mailbox changed" : "Preview required")}
              </h2>
              {!busy && <p>Preview the current rule to see the updated routes.</p>}
            </div>
          )}
        </section>
      </div>
      <details className="disclosure">
        <summary>Rule details &amp; revision history ({state.savedRules.length})</summary>
        <div className="disclosure-body">
          {preview && (
            <>
              <p>
                Plan <code>{preview.planHash}</code>
              </p>
              <pre className="pre-code">{JSON.stringify(preview.ast, null, 2)}</pre>
            </>
          )}
          {state.savedRules.map((r) => (
            <p key={r.ruleId}>
              <strong>
                v{r.revision} · {r.ast.plainEnglish}
              </strong>
              <br />
              {r.movedCount} moved · {r.protectedCount} protected ·{" "}
              {r.undoneAt
                ? "Undone (" + (r.restoredCount ?? 0) + " restored, " + (r.skippedCount ?? 0) + " skipped)"
                : r.legacyUnsafeUndo
                  ? "Legacy · undo locked"
                  : "Active"}
            </p>
          ))}
        </div>
      </details>
    </section>
  );
};
