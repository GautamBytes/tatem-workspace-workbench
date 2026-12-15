import "./outbox.css";
import React, { useEffect, useState } from "react";
import type { OperatorId, OutboxItem, WorkspaceStateResponse } from "../../shared/types.js";
import { ApiError, dispatchOutboxApi, editOutboxApi, reconcileOutboxApi, retryOutboxApi } from "../api.js";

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

export const OutboxView: React.FC<Props> = ({ state, activeOperator, onStateChange, onBanner }) => {
  const [selectedId, setSelectedId] = useState<string>(state.outbox[0]?.outboxId ?? "out_wdr_4092");
  const selected = state.outbox.find((o) => o.outboxId === selectedId) ?? state.outbox[0] ?? null;

  const [device2Text, setDevice2Text] = useState("");
  const staleMacVersion = 1;
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (selected) {
      setDevice2Text(selected.body);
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
    onBanner(null);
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

  if (!selected) return <div className="panel">No scheduled messages.</div>;

  const sent = selected.status === "SENT";
  const review = selected.status === "NEEDS_REVIEW";
  const copies = deliveredForSelected.length;
  const dropped = selected.attempts.some((a) => a.outcome === "DROPPED_PRE_ACK");
  const timeout = selected.attempts.some((a) => a.outcome === "TIMED_OUT_UNCERTAIN");
  const recovered = selected.events.some((e) => e.eventType === "RECONCILED_SENT_EXACTLY_ONCE");
  const editable = !busy && selected.status === "SCHEDULED";
  const stages = [
    { label: "Scheduled", done: true },
    {
      label: copies ? "Provider accepted" : timeout ? "Request timed out" : "Provider accepts",
      done: !!copies,
      warning: timeout && !copies
    },
    {
      label: dropped ? "Reply lost" : timeout ? "No confirmation" : sent ? "Reply received" : "Confirmation",
      done: sent && !dropped && !timeout,
      warning: dropped || timeout
    },
    {
      label: recovered
        ? "Matched after restart"
        : sent
          ? "Sent"
          : review
            ? "Needs review"
            : "Verify delivery",
      done: sent,
      warning: review
    }
  ];
  const description = sent
    ? recovered
      ? "The original message ID matched the provider’s Sent folder. No resend was needed."
      : "The provider confirmed the saved draft."
    : review
      ? "Delivery is uncertain. Check again or confirm a retry with the same key."
      : deliveryUnresolved
        ? "Confirmation never arrived. Editing and automatic retries are paused until the provider’s records are checked."
        : "Try losing the connection just after the provider accepts this message.";
  const send = (mode: Parameters<typeof dispatchOutboxApi>[2]) =>
    runAction(async () => {
      const res = await dispatchOutboxApi(
        activeOperator,
        selected.outboxId,
        mode,
        selected.lastEditedDevice,
        selected.draftVersion
      );
      onStateChange(res.state);
    });
  const reconcile = (online: boolean) =>
    runAction(async () => {
      const res = await reconcileOutboxApi(activeOperator, selected.outboxId, online);
      onStateChange(res.state);
    });

  return (
    <section className="out-view">
      <div className="view-header">
        <div>
          <h1 className="view-title">Reliable outbox</h1>
          <p className="view-sub">
            Simulate a connection failure and check whether a scheduled email went through.
          </p>
        </div>
        <span className="pill">Local mail simulator</span>
      </div>
      <div className="out-grid">
        <aside className="panel out-queue" aria-label="Scheduled emails">
          <div className="section-label">Send later · {state.outbox.length}</div>
          {state.outbox.map((item) => (
            <button
              key={item.outboxId}
              disabled={busy}
              className="out-item"
              aria-pressed={item.outboxId === selected.outboxId}
              onClick={() => {
                setSelectedId(item.outboxId);
                onBanner(null);
              }}
            >
              <span className="out-row">
                <strong>{item.toName}</strong>
                <span className={statusPillClass(item.status)}>{statusLabel(item.status)}</span>
              </span>
              <span>{item.subject}</span>
              <small>
                {item.scheduledFor} · v{item.draftVersion}
              </small>
            </button>
          ))}
        </aside>
        <section className="panel out-receipt" aria-label="Delivery status">
          <div className="out-row">
            <div>
              <div className="section-label">To {selected.toName}</div>
              <h2>{selected.subject}</h2>
            </div>
          </div>
          <ol id="out-timeline" data-testid="out-timeline" aria-label="Delivery timeline">
            {stages.map((stage, i) => (
              <li key={i} className={stage.warning ? "warning" : stage.done ? "done" : ""}>
                <span>{stage.warning ? "!" : stage.done ? "✓" : i + 1}</span>
                {stage.label}
              </li>
            ))}
          </ol>
          <div
            className="out-result"
            data-state={sent ? "sent" : deliveryUnresolved ? "waiting" : "idle"}
            role="status"
          >
            <div>
              <h3>{recovered ? "Delivery confirmed" : statusLabel(selected.status)}</h3>
              <p>{description}</p>
            </div>
            <div>
              <b id="out-sent-count" data-testid="out-sent-count">
                {copies} {copies === 1 ? "copy" : "copies"}
              </b>
              <small>In provider Sent</small>
            </div>
          </div>
          <div className="out-row out-commands">
            {!sent && !deliveryUnresolved ? (
              <>
                <button
                  id="out-drop"
                  data-testid="out-drop"
                  className="btn btn-primary"
                  disabled={!editable}
                  onClick={() => send("drop_ack_after_accept")}
                >
                  Drop after acceptance
                </button>
                <button
                  id="out-timeout"
                  data-testid="out-timeout"
                  className="btn"
                  disabled={!editable}
                  onClick={() => send("uncertain_timeout")}
                >
                  Simulate timeout
                </button>
                <button className="btn" disabled={!editable} onClick={() => send("clean")}>
                  Send normally
                </button>
              </>
            ) : deliveryUnresolved ? (
              <>
                <button
                  id="out-reconcile"
                  data-testid="out-reconcile"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => reconcile(true)}
                >
                  Restart &amp; reconcile
                </button>
                <button className="btn" disabled={busy} onClick={() => reconcile(false)}>
                  Check while offline
                </button>
                {review && (
                  <button
                    className="btn"
                    id="out-retry"
                    data-testid="out-retry"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () =>
                        onStateChange((await retryOutboxApi(activeOperator, selected.outboxId)).state)
                      )
                    }
                  >
                    Confirm safe retry
                  </button>
                )}
              </>
            ) : (
              <>
                <span className="pill pill-green">Sent · v{selected.deliveredVersion}</span>
                <span>
                  {selected.attemptCount} {selected.attemptCount === 1 ? "attempt" : "attempts"} · {copies}{" "}
                  {copies === 1 ? "copy" : "copies"}
                </span>
              </>
            )}
          </div>
        </section>
      </div>
      <details key={selected.outboxId} className="disclosure">
        <summary>
          <span className="disclosure-label">Draft on a second device</span>
          <small>
            {deliveryUnresolved ? "Locked during recovery" : selected.lastEditedDevice} · v
            {selected.draftVersion}
          </small>
        </summary>
        <div className="disclosure-body">
          <textarea
            className="textarea"
            aria-label="Draft on iPhone"
            value={device2Text}
            disabled={!editable}
            onChange={(e) => setDevice2Text(e.target.value)}
          />
          <div className="actions-row">
            <button
              className="btn"
              disabled={!editable || !device2Text.trim()}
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
              Save iPhone edit · v{selected.draftVersion + 1}
            </button>
            {deliveryUnresolved && (
              <button
                className="btn btn-danger"
                disabled={busy}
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
                Test edit while locked
              </button>
            )}
            {selected.draftVersion > staleMacVersion && editable && (
              <button
                className="btn btn-danger"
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
                Test stale Mac send · v{staleMacVersion}
              </button>
            )}
          </div>
        </div>
      </details>
      <details className="disclosure">
        <summary>
          <span className="disclosure-label">Delivery evidence</span>
          <small>
            {selected.events.length} events · {selected.attemptCount}{" "}
            {selected.attemptCount === 1 ? "attempt" : "attempts"}
          </small>
        </summary>
        <div className="disclosure-body">
          <p>
            Message ID　<code>{selected.messageId}</code>
          </p>
          <p>
            Idempotency key　<code>{selected.idempotencyKey}</code>
          </p>
          {selected.lastError && <p>{selected.lastError}</p>}
          <div className="table-scroll">
            <table className="compact-table">
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Version</th>
                  <th>Device</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {selected.events.map((e) => (
                  <tr key={e.eventId}>
                    <td>{e.eventType}</td>
                    <td>v{e.draftVersion}</td>
                    <td>{e.deviceId}</td>
                    <td>{e.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {selected.attempts.map((a) => (
            <details key={a.attemptId}>
              <summary>
                {a.outcome} · v{a.submittedVersion}
              </summary>
              <p>{a.submittedSubject}</p>
              <p>{a.submittedBody}</p>
            </details>
          ))}
          <h3>Mock provider Sent history · {state.providerSentLog.length}</h3>
          {state.providerSentLog.map((rec) => (
            <p key={rec.providerMessageId}>
              <strong>{rec.toEmail}</strong> · v{rec.draftVersion} · {rec.subject}
              <br />
              <code>
                {rec.providerMessageId} · {rec.messageId}
              </code>
            </p>
          ))}
        </div>
      </details>
    </section>
  );
};
