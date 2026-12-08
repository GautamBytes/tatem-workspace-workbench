# Tatem Workspace Workbench — 75–90s Demo Recording Runbook

An **independent Tatem-inspired prototype** running strictly locally on Node.js 22+ and local SQLite WAL with synthetic fixtures. No live APIs, real email accounts, or external network calls are used.

---

## 1. One-Time Setup Before Recording

Run all commands below from the repository root. If you are starting from a fresh checkout, install dependencies first as shown in [README.md](../README.md#quickstart-node-22--local-sqlite).

1. **Build the local production bundle:**
   ```bash
   npm run build
   ```
2. **Create a clean disposable recording database & start the production server:**
   ```bash
   rm -f /tmp/tatem-demo-recording.sqlite3 /tmp/tatem-demo-recording.sqlite3-wal /tmp/tatem-demo-recording.sqlite3-shm
   HOST=127.0.0.1 PORT=4185 TATEM_WORKBENCH_DB=/tmp/tatem-demo-recording.sqlite3 node dist/server/server/index.js
   ```
   Wait for:
   ```text
   Tatem Workspace Workbench listening at http://127.0.0.1:4185
   ```
3. **Browser windows & capture framing:**
   - Open **Window 1 (Primary recording window — Devon)** at `http://127.0.0.1:4185` (1280×800 or 1440×900, 100% zoom, Light mode).
   - Open **Window 2 (Isolated Incognito/Private window — Maya)** at `http://127.0.0.1:4185` (kept off-screen or side-by-side so Maya can claim `#WDR-4092` in a separate browser context).
   - Verify the **opening screen** in Window 1 shows:
     - Header: `Tatem Workspace Workbench · Independent local prototype · SQLite WAL v3`
     - Active tab: **1. Shared Handoffs** (`Important (3)`), **2. Reliable Outbox (`2`)**, **3. Inbox Rules with Preview**
     - Selected thread: **Early check-in & heated pool request — Reservation #WDR-4092**, badge **`Unclaimed`**

---

## 2. Reset Between Takes (10 Seconds)

To reset cleanly to the exact opening screen before any retake:

```bash
curl -s -X POST http://127.0.0.1:4185/api/reset -H "x-tatem-operator: maya" > /dev/null
```

Then in **both** browser windows:
- Clear site `localStorage` (DevTools Console: `localStorage.clear(); location.reload();`) — or click **Reset Demo** in the top-right bar of Window 1, then reload Window 2.
- Confirm Window 1 is on **Maya (Lead)** or **Devon (Ops)** as desired for the opening frame, thread `#WDR-4092` shows **`Unclaimed`**, and `#guest-reply-box` is empty.

---

## 3. 75–90 Second Beat Sheet (Exact Clicks & Expected States)

> **Framing line for opening/closing voiceover or title card:**
> *"This is an independent Tatem-inspired prototype — built locally on SQLite WAL with synthetic data — exploring Shared Handoffs, a Reliable Outbox, and Inbox Rules with Preview."*

### Beat 1 · 0:00–0:35 · Shared Handoffs *(Lead Demo)*
**Goal:** Show Devon's offline draft surviving a full page reload, Maya claiming reply ownership in a second context, the server blocking Devon's duplicate send (`409`), and Devon recovering the draft as an internal handoff note.

1. **Click `Devon (Ops)`** in the top bar of Window 1.
   - **Expected state:** Top-right shows `5 threads visible to Devon`; `#WDR-4092` is selected (`Unclaimed`).
2. **Click `Online`** in Window 1 to toggle offline mode.
   - **Expected state:** Pill switches to amber **`Offline`**; amber banner confirms pending edits persist in browser storage across reloads.
3. **Click `#guest-reply-box` and type/paste:**
   `Hi Elena — 1:00 PM early check-in is set, and Pacific Pool confirmed 84°F heating Friday morning.`
   - **Expected state:** Draft badge shows **`Pending local edit (base v0)`**.
4. **Reload Window 1 (`Cmd+R`).**
   - **Expected state:** Exact draft text survives intact inside `#guest-reply-box` with **`Pending local edit (base v0)`** still active.
5. **In Window 2 (Maya), click `Claim Reply`** (or press `A`) on `#WDR-4092`.
   - **Expected state:** Window 2 updates to **`Owned by Maya Lin`** (`claim v2`).
6. **Back in Window 1 (Devon), reload (`Cmd+R`)** (or toggle **`Offline` → `Online`**) to refresh live ownership.
   - **Expected state:** Window 1 immediately shows **`Owned by Maya Lin`**, amber conflict banner **`Send blocked — Maya Lin owns the next reply`**, primary button disabled as **`Send Blocked (Owned by Maya)`**, and Devon's draft still intact below.
7. **Click `Test Server 409 Block`.**
   - **Expected state:** Red banner shows **`[409 OWNERSHIP_CONFLICT]`**; server draft and outbound messages stay untouched (`0` duplicate replies sent).
8. **Click `Convert Draft to Internal Note`** in the amber conflict banner.
   - **Expected state:** Green banner confirms conversion; new note appears under **Internal Team Notes** labeled **`Devon Brooks · Converted from offline draft`**; `#guest-reply-box` clears cleanly.

---

### Beat 2 · 0:35–1:00 · Reliable Outbox *(Drop ACK + Real Restart + Reconcile)*
**Goal:** Show a dropped provider acknowledgment locking `v1`, surviving a real Node server stop/restart, and reconciling cleanly to one single mock delivery.

1. **Click `2. Reliable Outbox`** in the tab bar (or press `2`).
   - **Expected state:** Shows 2 scheduled items (`out_wdr_4092` selected, `Scheduled · v1`), `0 total delivered` in the Mock Provider Sent Ledger.
2. **Click `Drop Connection After Provider Accepts`.**
   - **Expected state:** Status changes to **`Checking delivery`**, badge shows **`in-flight v1 (locked)`**, and the Mock Provider Sent Ledger shows **`1 total delivered`** (`v1`).
   - *(Optional 3-second highlight: click `Test Device-2 Edit During Checking Delivery` to flash `[409 DELIVERY_IN_PROGRESS]` proving unsubmitted edits cannot hijack an in-flight delivery.)*
3. **Stop and restart the local server process** in the terminal:
   ```bash
   # Press Ctrl+C in the server terminal, then restart against the SAME recording DB:
   HOST=127.0.0.1 PORT=4185 TATEM_WORKBENCH_DB=/tmp/tatem-demo-recording.sqlite3 node dist/server/server/index.js
   ```
4. **Reload Window 1 (`Cmd+R`) and click `2. Reliable Outbox`.**
   - **Expected state:** `in-flight v1 (locked)` and `Checking delivery` persist across the real server restart with **zero** automatic duplicate resends (`1 total delivered`).
5. **Click `Reconcile Provider Sent History`.**
   - **Expected state:** Status resolves to **`Sent · v1 confirmed`**, green reconciliation banner confirms provider `Message-ID` match, and Mock Provider Sent Ledger stays at **`1 total delivered`**.

---

### Beat 3 · 1:00–1:25 · Inbox Rules with Preview *(Protect Overdue Invoice + Revision-Aware Partial Undo)*
**Goal:** Show dry-run impact catching an overdue invoice before anything moves, applying an exception rule, manually moving one thread, and running revision-aware Undo that preserves the manual move.

1. **Switch to `Maya (Lead)`** (so all 10 threads are visible: `10 threads visible to Maya`) and **click `3. Inbox Rules with Preview`** (or press `3`).
   - **Expected state:** Default broad rule (`Put receipts and invoices in Finance`) displays amber warning catching **Invoice #8841 OVERDUE — Action required before Friday guest check-in ($640)** (`4 move to Finance`).
2. **Click `+ Keep overdue invoices in Important`** (quick-refinement chip).
   - **Expected state:** Rule updates to `Put receipts in Finance, but keep overdue invoices in Important`; dry-run preview updates in `<5ms` to **`3 move to Finance · 1 protected in Important`** (`Invoice #8841 OVERDUE` protected in `Important`).
3. **Click `Apply Rule (3)`.**
   - **Expected state:** Green banner confirms **`Applied rule v1: moved 3 thread(s), protected 1.`**
4. **Click `1. Shared Handoffs` → `Finance` split → click `Vercel Billing` → change the `Split:` dropdown from `Finance` to `Team`.**
   - **Expected state:** Banner confirms **`Moved thread to team`**; `Vercel Billing` now lives in `Team` (`split r3`).
5. **Click `3. Inbox Rules with Preview` → click `Undo Last Rule`** (or press `Z`).
   - **Expected state:** Banner confirms **`Undid rule v1: restored 2 thread(s), skipped 1 thread(s)`** — AWS and Linear receipts return to `Important`, **Vercel Billing stays in `Team`** (later manual move preserved), and **Invoice #8841 OVERDUE stays protected in `Important`**.

### Outro · 1:25–1:30
- Hold briefly on the partial-undo confirmation (or press `Cmd+K` for a 2-second glimpse of the keyboard command palette) and close:
  > *"Independent Tatem-inspired prototype — Shared Handoffs, Reliable Outbox, and Inbox Rules with Preview running locally on SQLite WAL."*

---

## 4. Clean Up After Recording

Stop the local server (`Ctrl+C`) and remove the disposable recording database:
```bash
rm -f /tmp/tatem-demo-recording.sqlite3 /tmp/tatem-demo-recording.sqlite3-wal /tmp/tatem-demo-recording.sqlite3-shm
```
