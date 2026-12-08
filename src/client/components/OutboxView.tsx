import React, { useEffect, useState } from "react";
import type { OperatorId, OutboxItem, WorkspaceStateResponse } from "../../shared/types.js";
import {
  ApiError,
  dispatchOutboxApi,
  editOutboxApi,
  reconcileOutboxApi,
  retryOutboxApi
} from "../api.js";

interface Props {
  state: WorkspaceStateResponse;
  activeOperator: OperatorId;
  onStateChange: (next: WorkspaceStateResponse) => void;
  onBanner: (banner: { tone: "green" | "amber" | "danger"; text: string } | null) => void;
}

function statusPillClass(status: OutboxItem["status"]): string {
  switch (status) {
    case "SENT":
      return "pill pill-green";
    case "CHECKING_DELIVERY":
      return "pill pill-amber";
    case "NEEDS_REVIEW":
      return "pill pill-danger";
    default:
      return "pill pill-blue";
  }
}

function statusLabel(status: OutboxItem["status"]): string {
  switch (status) {
    case "SCHEDULED":
      return "Scheduled";
    case "SENDING":
      return "Sending";
    case "CHECKING_DELIVERY":
      return "Checking delivery";
    case "NEEDS_REVIEW":
      return "Needs review";
    case "SENT":
      return "Sent";
    case "CANCELLED":
      return "Cancelled";
  }
}

export const OutboxView: React.FC<Props> = ({
  state,
  activeOperator,
  onStateChange,
  onBanner
}) => {
  const [selectedId, setSelectedId] = useState<string>(state.outbox[0]?.outboxId ?? "out_wdr_4092");
  const selected =
    state.outbox.find((o) => o.outboxId === selectedId) ?? state.outbox[0] ?? null;

  const [device2Text, setDevice2Text] = useState("");
  const [staleMacVersion, setStaleMacVersion] = useState<number>(1);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (selected) {
      setDevice2Text(selected.body);
      setStaleMacVersion(1);
    }
  }, [selected?.outboxId]);

  const deliveredForSelected = selected
    ? state.providerSentLog.filter((p) => p.idempotencyKey === selected.idempotencyKey)
    : [];

  const deliveryUnresolved = Boolean(
    selected &&
      (selected.status === "CHECKING_DELIVERY" ||
        selected.status === "NEEDS_REVIEW" ||
        selected.status === "SENDING" ||
        selected.inFlightVersion !== null)
  );

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError) {
        onBanner({ tone: "danger", text: `[${err.status} ${err.code}] ${err.message}` });
      } else {
        onBanner({ tone: "danger", text: err instanceof Error ? err.message : "Outbox action failed" });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="view-header">
        <div>
          <h1 className="view-title">Reliable Outbox · Durable Send Later</h1>
          <p className="view-sub">
            Binds every send attempt to an immutable draft version and payload, locks in-place edits
            while delivery is unresolved, and reconciles only the version confirmed in provider Sent
            history.
          </p>
        </div>
      </div>

      <div className="two-col">
        {/* Left: Durable Outbox Queue + Provider Sent History */}
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <section className="panel" aria-label="Durable outbox queue">
            <div className="section-label">Local SQLite Outbox Queue ({state.outbox.length})</div>
            <div className="thread-list">
              {state.outbox.map((item) => (
                <button
                  key={item.outboxId}
                  type="button"
                  className={`thread-row ${selected?.outboxId === item.outboxId ? "selected" : ""}`}
                  onClick={() => setSelectedId(item.outboxId)}
                >
                  <div className="row-head">
                    <span className="row-sender">{item.toName}</span>
                    <span className={statusPillClass(item.status)}>
                      {item.status === "SENT" && item.deliveredVersion
                        ? `Sent (v${item.deliveredVersion})`
                        : statusLabel(item.status)}
                    </span>
                  </div>
                  <div className="row-subject">{item.subject}</div>
                  <div className="brand-sub mono">
                    {item.scheduledFor} · draft v{item.draftVersion} · {item.lastEditedDevice}
                  </div>
                </button>
              ))}
            </div>
          </section>

          <section className="panel" aria-label="Mock provider sent history">
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
                marginBottom: 8
              }}
            >
              <span className="section-label" style={{ margin: 0 }}>
                Mock Provider Sent Ledger
              </span>
              <span className="pill pill-green">
                {state.providerSentLog.length} total delivered
              </span>
            </div>

            {state.providerSentLog.length === 0 ? (
              <div className="panel-subtle" style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                No messages accepted by the mock mail provider yet. Run a fault drill on the right
                to verify immutable version delivery.
              </div>
            ) : (
              state.providerSentLog.map((rec) => (
                <div key={rec.providerMessageId} className="panel-subtle" style={{ marginBottom: 8 }}>
                  <div className="row-head">
                    <strong className="mono" style={{ fontSize: 12 }}>
                      {rec.providerMessageId}
                    </strong>
                    <span className="pill pill-green">1 copy · v{rec.draftVersion}</span>
                  </div>
                  <div className="brand-sub mono" style={{ marginTop: 4 }}>
                    {rec.messageId} → {rec.toEmail}
                  </div>
                  <div style={{ fontSize: 12.5, marginTop: 4 }}>{rec.subject}</div>
                </div>
              ))
            )}
          </section>
        </div>

        {/* Right: Active Outbox Item, 3 Fault Drills & Event Log */}
        <section className="panel" aria-label="Outbox reconciliation controls">
          {!selected ? (
            <div style={{ color: "var(--ink-muted)" }}>Select an outbox item.</div>
          ) : (
            <>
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
                <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                    <span className={statusPillClass(selected.status)}>
                      {selected.status === "SENT" && selected.deliveredVersion
                        ? `Sent · v${selected.deliveredVersion} confirmed`
                        : statusLabel(selected.status)}
                    </span>
                    <span className="pill">draft v{selected.draftVersion}</span>
                    {selected.inFlightVersion !== null && (
                      <span className="pill pill-amber">
                        in-flight v{selected.inFlightVersion} (locked)
                      </span>
                    )}
                    <span className="pill">Provider copies: {deliveredForSelected.length}</span>
                  </div>
                  <h2 className="view-title" style={{ fontSize: 16 }}>
                    {selected.subject}
                  </h2>
                  <div className="brand-sub mono" style={{ marginTop: 4 }}>
                    To: {selected.toName} &lt;{selected.toEmail}&gt; · {selected.messageId}
                  </div>
                </div>
              </div>

              {selected.lastError && (
                <div
                  className={`banner ${selected.status === "NEEDS_REVIEW" ? "danger" : "amber"}`}
                  style={{ marginBottom: 14 }}
                >
                  <span>{selected.lastError}</span>
                </div>
              )}

              {/* 1. Crash & Network Fault Drills */}
              <div className="panel-subtle" style={{ marginBottom: 14 }}>
                <div className="section-label">1. Crash &amp; Network Fault Drills</div>
                <div className="actions-row" style={{ marginTop: 4 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy || selected.status === "SENT" || deliveryUnresolved}
                    onClick={() =>
                      runAction(async () => {
                        const res = await dispatchOutboxApi(
                          activeOperator,
                          selected.outboxId,
                          "drop_ack_after_accept",
                          selected.lastEditedDevice
                        );
                        onStateChange(res.state);
                        onBanner({
                          tone: "amber",
                          text: `Mock provider accepted immutable v${res.item.inFlightVersion}, then connection dropped before ACK. Edits are locked until reconciliation resolves.`
                        });
                      })
                    }
                  >
                    Drop Connection After Provider Accepts
                  </button>

                  <button
                    type="button"
                    className="btn btn-amber btn-sm"
                    disabled={busy || selected.status === "SENT" || deliveryUnresolved}
                    onClick={() =>
                      runAction(async () => {
                        const res = await dispatchOutboxApi(
                          activeOperator,
                          selected.outboxId,
                          "uncertain_timeout",
                          selected.lastEditedDevice
                        );
                        onStateChange(res.state);
                        onBanner({
                          tone: "amber",
                          text: "Provider timed out with unconfirmed delivery. Reconcile to hold safely in Needs review."
                        });
                      })
                    }
                  >
                    Simulate Uncertain Timeout
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy || selected.status === "SENT" || deliveryUnresolved}
                    onClick={() =>
                      runAction(async () => {
                        const res = await dispatchOutboxApi(
                          activeOperator,
                          selected.outboxId,
                          "clean",
                          selected.lastEditedDevice
                        );
                        onStateChange(res.state);
                        onBanner({ tone: "green", text: res.message });
                      })
                    }
                  >
                    Send Cleanly Now
                  </button>
                </div>

                {(selected.status === "CHECKING_DELIVERY" ||
                  selected.status === "NEEDS_REVIEW") && (
                  <div
                    className="actions-row"
                    style={{
                      marginTop: 12,
                      paddingTop: 10,
                      borderTop: "1px solid var(--border-hairline)"
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={() =>
                        runAction(async () => {
                          const res = await reconcileOutboxApi(
                            activeOperator,
                            selected.outboxId,
                            true
                          );
                          onStateChange(res.state);
                          onBanner({
                            tone: res.item.status === "SENT" ? "green" : "amber",
                            text: res.message
                          });
                        })
                      }
                    >
                      Reconcile Provider Sent History
                    </button>

                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() =>
                        runAction(async () => {
                          const res = await reconcileOutboxApi(
                            activeOperator,
                            selected.outboxId,
                            false
                          );
                          onStateChange(res.state);
                          onBanner({ tone: "amber", text: res.message });
                        })
                      }
                    >
                      Reconcile While Provider Offline
                    </button>

                    {selected.status === "NEEDS_REVIEW" && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() =>
                          runAction(async () => {
                            const res = await retryOutboxApi(activeOperator, selected.outboxId);
                            onStateChange(res.state);
                            onBanner({ tone: "green", text: res.message });
                          })
                        }
                      >
                        Confirm Safe Idempotent Retry
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* 2. Second-Device Edit (locked while delivery is unresolved!) */}
              <div className="panel-subtle" style={{ marginBottom: 14 }}>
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
                  <span className="section-label" style={{ margin: 0 }}>
                    2. Second-Device Edit (iPhone 16 Pro · bumps draftVersion)
                  </span>
                  {deliveryUnresolved && (
                    <span className="pill pill-amber">
                      Edit locked while v{selected.inFlightVersion ?? selected.draftVersion} delivery resolves
                    </span>
                  )}
                </div>

                <textarea
                  className="textarea"
                  value={device2Text}
                  disabled={selected.status === "SENT"}
                  onChange={(e) => setDevice2Text(e.target.value)}
                />
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={
                      busy ||
                      selected.status === "SENT" ||
                      deliveryUnresolved ||
                      !device2Text.trim()
                    }
                    onClick={() =>
                      runAction(async () => {
                        const res = await editOutboxApi(
                          activeOperator,
                          selected.outboxId,
                          device2Text,
                          "iPhone 16 Pro (Device 2)",
                          selected.draftVersion
                        );
                        onStateChange(res.state);
                        onBanner({ tone: "green", text: res.message });
                      })
                    }
                  >
                    Save Edit from Device 2 (→ v{selected.draftVersion + 1})
                  </button>

                  {deliveryUnresolved && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={busy || !device2Text.trim()}
                      onClick={() =>
                        runAction(async () => {
                          await editOutboxApi(
                            activeOperator,
                            selected.outboxId,
                            device2Text,
                            "iPhone 16 Pro (Device 2)",
                            selected.draftVersion
                          );
                        })
                      }
                    >
                      Test Device-2 Edit During Checking Delivery (Expect 409)
                    </button>
                  )}

                  {!deliveryUnresolved &&
                    selected.draftVersion > staleMacVersion &&
                    selected.status !== "SENT" && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={busy}
                        onClick={() =>
                          runAction(async () => {
                            await dispatchOutboxApi(
                              activeOperator,
                              selected.outboxId,
                              "clean",
                              "MacBook Pro (Stale Timer)",
                              staleMacVersion
                            );
                          })
                        }
                      >
                        Test Stale v{staleMacVersion} Send (Expect 409)
                      </button>
                    )}
                </div>
              </div>

              {/* 3. Immutable Attempts & Durable Event Log */}
              <details className="disclosure" open>
                <summary>
                  <span className="disclosure-label">Outbox Event Log &amp; Immutable Attempts</span>
                  <span className="brand-sub">
                    {selected.attempts.length} attempt(s) · {selected.events.length} SQLite events
                  </span>
                </summary>
                <div className="disclosure-body">
                  <div className="table-scroll">
                    <table className="compact-table">
                      <thead>
                        <tr>
                          <th>Event</th>
                          <th>Ver</th>
                          <th>Device</th>
                          <th>Detail</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selected.events.map((evt) => (
                          <tr key={evt.eventId}>
                            <td>
                              <span className="pill">{evt.eventType}</span>
                            </td>
                            <td className="mono">v{evt.draftVersion}</td>
                            <td style={{ whiteSpace: "nowrap" }}>{evt.deviceId}</td>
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
