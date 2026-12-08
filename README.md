# Tatem Workspace Workbench

An **independent Tatem-inspired prototype** extending Tatem’s published direction—a fast, keyboard-first, local-SQLite split inbox evolving into a collaborative workspace—framed around real guest-reservation and startup operations scenarios relevant to Tatem’s team today.

Everything runs strictly locally on **Node.js 22+** using `node:sqlite` (WAL mode + `BEGIN IMMEDIATE` atomic transactions) and locally bundled fonts (**Inter** and **JetBrains Mono**, SIL OFL licenses in [docs/licenses/](docs/licenses/)). **All conversations, reservations, operators, attachments, and mail provider events are synthetic demo data**—nothing calls live Gmail/Outlook/Tatem/Wander APIs or sends real emails.

## Quickstart (Node 22 + local SQLite)

```bash
node -v   # requires v22+
npm install
npm run build
npm start
```

Open `http://127.0.0.1:4185` (or configure `PORT` / `TATEM_WORKBENCH_DB`). Click **Reset Demo** in the top bar at any time to restore the initial synthetic state. For a repeatable 75–90 second local screen recording script, see [docs/demo-recording-runbook.md](docs/demo-recording-runbook.md).

To run TypeScript typechecking and all **19** integration, concurrency, migration, and ACL tests:

```bash
npm run typecheck
npm test
```

## The Three Workflows

All three demos share one SQLite WAL database, a **`Cmd+K` command palette**, keyboard shortcuts (`1`/`2`/`3` views, `J`/`K` or `↑`/`↓` threads, `A` claim reply, `Z` undo rule, `M` Light/Dark mode), and Light/Dark modes.

### 1. Shared Handoffs *(Lead Demo — Guest Reservation Coordination)*
Coordinates two operators (**Maya** and **Devon**) on a shared guest inquiry (**Reservation #WDR-4092 · Big Sur Ridge**) without forwarding chains or double-replying:
- Click **Simulate Offline Claim Conflict** (or switch to **Devon → Offline → Draft**, then **Maya → Claim Reply**, then reconnect **Devon**).
- **Atomic ownership CAS:** Concurrent claims use SQLite `BEGIN IMMEDIATE` compare-and-swap on `claimVersion`, rejecting stale claims with `409 OWNERSHIP_CONFLICT`.
- **Surviving draft & clean resolution:** When Devon reconnects, their offline draft survives, the thread shows **Owned by Maya**, **Send** is blocked (`409`), and Devon can **Convert Draft to Internal Note** or **Take Over Ownership**.
- **Server-enforced revocation & attachment ACLs:** Expand **Access, attachment ACLs & audit trail** to revoke Devon’s access (`403 ACCESS_REVOKED` on thread + shared itinerary PDF) and verify Devon can never fetch Maya’s private mailbox attachment (`403 ATTACHMENT_FORBIDDEN`).

![Shared Handoffs — offline claim conflict and owner badges](docs/screenshots/1-shared-handoffs-conflict.png)

### 2. Reliable Outbox *(Systems Demo — Durable Send Later & Crash Recovery)*
Connects Tatem’s `Send Later` plans to a durable local SQLite queue with stable `Message-ID`s, idempotency keys, and monotonic `draftVersion`s:
- **Drop Connection After Provider Accepts:** Mock provider accepts and persists 1 copy, then drops before ACK (`Checking delivery`). Click **Simulate App Restart & Reconcile** to query provider Sent history by `Message-ID` and reconcile cleanly to **Sent** with **1 single delivered copy (0 duplicates)**.
- **Uncertain Timeout:** Refuses blind auto-resend and holds safely in **Needs review** until explicit confirmation (**Confirm Safe Idempotent Retry**).
- **Second-Device Edit:** Edit the scheduled draft from **Device 2 (`iPhone 16 Pro`)** (`v1 → v2`) and test a stale `v1` send (`409 STALE_DRAFT_VERSION`).

![Reliable Outbox — reconciled single delivered copy and event log](docs/screenshots/2-reliable-outbox-reconcile.png)

### 3. Inbox Rules with Preview *(Product Intelligence Demo — Local `<50ms` Split Routing)*
Compiles plain-English rules locally into a transparent, deterministic predicate AST with sub-50ms dry-run previews:
- Starts on *"Put receipts and invoices in Finance"*, immediately catching **Invoice #8841 OVERDUE — Action required** before anything moves.
- Click **+ Keep overdue invoices in Important** (or edit freely) to verify **Exception beats Route** in `<5ms` local eval time: 3 routine receipts move to `Finance` while the urgent invoice stays pinned in `Important`.
- Click **Apply Rule** and press **`Z`** (or **Undo Last Rule**) to atomically restore previous splits across SQLite revisions.

![Inbox Rules with Preview — overdue invoice protected in Important](docs/screenshots/3-inbox-rules-preview.png)
