import type {
  OperatorId,
  OperatorProfile,
  SplitId
} from "../shared/types.js";

export const OPERATORS: Record<OperatorId, OperatorProfile> = {
  maya: {
    id: "maya",
    name: "Maya Lin",
    role: "Concierge Ops Lead",
    email: "maya@bigsur-ops.example",
    initials: "ML"
  },
  devon: {
    id: "devon",
    name: "Devon Brooks",
    role: "Guest Operations",
    email: "devon@bigsur-ops.example",
    initials: "DB"
  }
};

export interface SeedThread {
  threadId: string;
  split: SplitId;
  subject: string;
  senderName: string;
  senderEmail: string;
  snippet: string;
  receivedAt: string;
  unread: boolean;
  reservationCode: string | null;
  propertyName: string | null;
  rfcHeaders: Record<string, string>;
  mailboxOwnerId: OperatorId;
  sharedWith: OperatorId[];
  ownerId: OperatorId | null;
  messages: Array<{
    messageId: string;
    senderName: string;
    senderEmail: string;
    isOutbound: boolean;
    sentAt: string;
    body: string;
  }>;
  attachments: Array<{
    attachmentId: string;
    filename: string;
    sizeLabel: string;
    mimeType: string;
    scope: "shared_thread" | "private_mailbox";
    summary: string;
    contentText: string;
  }>;
  notes?: Array<{
    noteId: string;
    authorId: OperatorId;
    body: string;
    createdAt: string;
  }>;
}

export const SEED_THREADS: SeedThread[] = [
  {
    threadId: "thr_wdr_4092",
    split: "important",
    subject: "Early check-in & heated pool request — Reservation #WDR-4092",
    senderName: "Elena Rostova",
    senderEmail: "elena.rostova@guest-mail.example",
    snippet: "Our flight lands in Monterey at 11:30 AM Friday — could we drop luggage at 1 PM and confirm pool heating?",
    receivedAt: "2026-05-21T16:12:00Z",
    unread: true,
    reservationCode: "WDR-4092",
    propertyName: "Big Sur Ridge",
    rfcHeaders: {
      "Message-ID": "<guest-wdr-4092-01@guest-mail.example>",
      "X-Reservation-Id": "WDR-4092"
    },
    mailboxOwnerId: "maya",
    sharedWith: ["devon"],
    ownerId: null,
    messages: [
      {
        messageId: "msg_wdr_4092_1",
        senderName: "Elena Rostova",
        senderEmail: "elena.rostova@guest-mail.example",
        isOutbound: false,
        sentAt: "2026-05-21T16:12:00Z",
        body:
          "Hi team,\n\nWe are excited for our weekend stay at Big Sur Ridge (Reservation #WDR-4092). Our flight into Monterey arrives at 11:30 AM Friday.\n\nTwo quick questions:\n1. Can we drop our luggage and check in early around 1:00 PM instead of 4:00 PM?\n2. We requested heated pool prep (84°F) — can you confirm it will be warm before sunset?\n\nI attached our updated flight & arrival itinerary.\n\nThanks so much,\nElena"
      }
    ],
    attachments: [
      {
        attachmentId: "att_itinerary_4092",
        filename: "reservation-itinerary-WDR-4092.pdf",
        sizeLabel: "184 KB",
        mimeType: "application/pdf",
        scope: "shared_thread",
        summary: "Synthetic guest arrival summary: Monterey flight arrival 11:30 AM PT, 4 guests, heated pool add-on requested.",
        contentText:
          "RESERVATION ITINERARY #WDR-4092 (SYNTHETIC)\nProperty: Big Sur Ridge\nGuest: Elena Rostova (Party of 4)\nArrival: Friday 11:30 AM PT (MRY)\nAdd-on: Heated pool target 84F"
      }
    ],
    notes: [
      {
        noteId: "note_seed_4092",
        authorId: "maya",
        body: "Housekeeping confirmed Big Sur Ridge turnover finishes at 12:30 PM. Whoever replies should confirm 1:00 PM early check-in + 84°F pool target.",
        createdAt: "2026-05-21T16:18:00Z"
      }
    ]
  },
  {
    threadId: "thr_invoice_overdue",
    split: "important",
    subject: "Invoice #8841 OVERDUE — Action required before Friday guest check-in ($640)",
    senderName: "Pacific Pool & Spa",
    senderEmail: "billing@pacific-pool.example",
    snippet: "Urgent payment request: Invoice #8841 is 7 days overdue. Please settle today so Friday's pool heating visit stays scheduled.",
    receivedAt: "2026-05-21T15:40:00Z",
    unread: true,
    reservationCode: "WDR-4092",
    propertyName: "Big Sur Ridge",
    rfcHeaders: {
      "Message-ID": "<billing-8841-overdue@pacific-pool.example>",
      "X-Priority": "1 (Highest)"
    },
    mailboxOwnerId: "maya",
    sharedWith: ["devon"],
    ownerId: null,
    messages: [
      {
        messageId: "msg_pool_8841_1",
        senderName: "Pacific Pool & Spa",
        senderEmail: "billing@pacific-pool.example",
        isOutbound: false,
        sentAt: "2026-05-21T15:40:00Z",
        body:
          "Hello Big Sur Ridge Ops,\n\nThis is an urgent payment request: Invoice #8841 ($640.00 for heater thermostat replacement) is now 7 days overdue.\n\nAction required before 5:00 PM today so our technician stays dispatched for Friday morning's heated pool prep ahead of Reservation #WDR-4092.\n\n— Pacific Pool & Spa Billing"
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_guest_vip",
    split: "important",
    subject: "Airport transfer & crib setup — Reservation #WDR-4118",
    senderName: "Marcus Vance",
    senderEmail: "marcus.vance@guest-mail.example",
    snippet: "Checking whether the travel crib and high chair are confirmed for our Sunday stay at Tahoe Pines.",
    receivedAt: "2026-05-21T14:55:00Z",
    unread: false,
    reservationCode: "WDR-4118",
    propertyName: "Tahoe Pines",
    rfcHeaders: {
      "Message-ID": "<guest-wdr-4118@guest-mail.example>"
    },
    mailboxOwnerId: "maya",
    sharedWith: ["devon"],
    ownerId: "maya",
    messages: [
      {
        messageId: "msg_wdr_4118_1",
        senderName: "Marcus Vance",
        senderEmail: "marcus.vance@guest-mail.example",
        isOutbound: false,
        sentAt: "2026-05-21T14:55:00Z",
        body:
          "Hi Maya,\n\nQuick check ahead of Sunday's arrival at Tahoe Pines (#WDR-4118) — is the travel crib still set for the downstairs bedroom?\n\nBest,\nMarcus"
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_receipt_vercel",
    split: "important",
    subject: "Your May receipt #4812 — Pro Workspace ($120.00)",
    senderName: "Vercel Billing",
    senderEmail: "receipts@vercel-billing.example",
    snippet: "Payment receipt for May 2026 ($120.00 paid automatically via card ending 4242). No action required.",
    receivedAt: "2026-05-21T13:20:00Z",
    unread: false,
    reservationCode: null,
    propertyName: null,
    rfcHeaders: {
      "Auto-Submitted": "auto-generated",
      "List-Unsubscribe": "<mailto:unsub@vercel-billing.example>"
    },
    mailboxOwnerId: "maya",
    sharedWith: [],
    ownerId: null,
    messages: [
      {
        messageId: "msg_rcpt_vercel_1",
        senderName: "Vercel Billing",
        senderEmail: "receipts@vercel-billing.example",
        isOutbound: false,
        sentAt: "2026-05-21T13:20:00Z",
        body:
          "Receipt #4812\nAmount paid: $120.00 USD\nStatus: Paid automatically. Keep this receipt for your accounting records."
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_receipt_linear",
    split: "important",
    subject: "Receipt for Workspace Plus — Invoice #9021 (Paid)",
    senderName: "Linear",
    senderEmail: "billing@linear-billing.example",
    snippet: "Thank you for your payment of $96.00. Your monthly receipt and paid invoice summary are ready.",
    receivedAt: "2026-05-21T11:05:00Z",
    unread: false,
    reservationCode: null,
    propertyName: null,
    rfcHeaders: {
      "Auto-Submitted": "auto-generated",
      "List-Unsubscribe": "<mailto:unsub@linear-billing.example>"
    },
    mailboxOwnerId: "maya",
    sharedWith: [],
    ownerId: null,
    messages: [
      {
        messageId: "msg_rcpt_linear_1",
        senderName: "Linear",
        senderEmail: "billing@linear-billing.example",
        isOutbound: false,
        sentAt: "2026-05-21T11:05:00Z",
        body:
          "Monthly receipt for Workspace Plus (Invoice #9021).\nTotal paid: $96.00 USD via Autopay."
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_receipt_aws",
    split: "important",
    subject: "Monthly receipt & billing statement — May 2026",
    senderName: "Cloud Infra Billing",
    senderEmail: "no-reply@cloud-billing.example",
    snippet: "Your automated billing statement ($214.80) has been charged and settled. Receipt attached for finance records.",
    receivedAt: "2026-05-21T09:15:00Z",
    unread: false,
    reservationCode: null,
    propertyName: null,
    rfcHeaders: {
      "Auto-Submitted": "auto-generated"
    },
    mailboxOwnerId: "maya",
    sharedWith: [],
    ownerId: null,
    messages: [
      {
        messageId: "msg_rcpt_aws_1",
        senderName: "Cloud Infra Billing",
        senderEmail: "no-reply@cloud-billing.example",
        isOutbound: false,
        sentAt: "2026-05-21T09:15:00Z",
        body:
          "Automated billing statement & payment receipt for May 2026.\nTotal settled: $214.80 USD."
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_team_ops",
    split: "team",
    subject: "Turnaround checklist complete — Big Sur Ridge (#WDR-4092)",
    senderName: "Housekeeping Dispatch",
    senderEmail: "ops-bot@bigsur-ops.example",
    snippet: "All 28 inspection items signed off. Property ready for 12:30 PM early access.",
    receivedAt: "2026-05-21T15:58:00Z",
    unread: false,
    reservationCode: "WDR-4092",
    propertyName: "Big Sur Ridge",
    rfcHeaders: {
      "Auto-Submitted": "auto-generated"
    },
    mailboxOwnerId: "maya",
    sharedWith: ["devon"],
    ownerId: null,
    messages: [
      {
        messageId: "msg_team_ops_1",
        senderName: "Housekeeping Dispatch",
        senderEmail: "ops-bot@bigsur-ops.example",
        isOutbound: false,
        sentAt: "2026-05-21T15:58:00Z",
        body:
          "Big Sur Ridge turnaround completed at 12:30 PM PT.\nLinens, smart lock codes, and patio reset verified."
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_team_sync",
    split: "team",
    subject: "[tatem/sync-engine] PR #418 merged: SQLite WAL checkpoint tuning",
    senderName: "GitHub Notifications",
    senderEmail: "notifications@github.example",
    snippet: "Merged #418 into main — reduces local cache write contention during Gmail delta sync.",
    receivedAt: "2026-05-21T12:10:00Z",
    unread: false,
    reservationCode: null,
    propertyName: null,
    rfcHeaders: {
      "List-Unsubscribe": "<mailto:unsub@github.example>"
    },
    mailboxOwnerId: "maya",
    sharedWith: ["devon"],
    ownerId: null,
    messages: [
      {
        messageId: "msg_team_sync_1",
        senderName: "GitHub Notifications",
        senderEmail: "notifications@github.example",
        isOutbound: false,
        sentAt: "2026-05-21T12:10:00Z",
        body:
          "Merged PR #418 into main.\nSummary: tuned WAL checkpoint interval and batched delta writes to keep UI interactions under 50ms."
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_finance_payout",
    split: "finance",
    subject: "Payout confirmation #PO-7741 — Weekly settlement",
    senderName: "Stripe Payouts",
    senderEmail: "payouts@stripe-mail.example",
    snippet: "Weekly host settlement ($14,820.00) initiated to operating account ending 8821.",
    receivedAt: "2026-05-21T08:05:00Z",
    unread: false,
    reservationCode: null,
    propertyName: null,
    rfcHeaders: {
      "Auto-Submitted": "auto-generated"
    },
    mailboxOwnerId: "maya",
    sharedWith: [],
    ownerId: null,
    messages: [
      {
        messageId: "msg_fin_payout_1",
        senderName: "Stripe Payouts",
        senderEmail: "payouts@stripe-mail.example",
        isOutbound: false,
        sentAt: "2026-05-21T08:05:00Z",
        body:
          "Payout #PO-7741 for $14,820.00 USD has been initiated and will settle within 1 business day."
      }
    ],
    attachments: []
  },
  {
    threadId: "thr_maya_private",
    split: "important",
    subject: "Private — Q3 Ops compensation review (Confidential)",
    senderName: "People Ops",
    senderEmail: "people@bigsur-ops.example",
    snippet: "Confidential compensation memo for Maya Lin only — not shared with team inbox.",
    receivedAt: "2026-05-20T18:30:00Z",
    unread: false,
    reservationCode: null,
    propertyName: null,
    rfcHeaders: {
      "Message-ID": "<private-comp-q3@bigsur-ops.example>"
    },
    mailboxOwnerId: "maya",
    sharedWith: [],
    ownerId: "maya",
    messages: [
      {
        messageId: "msg_private_1",
        senderName: "People Ops",
        senderEmail: "people@bigsur-ops.example",
        isOutbound: false,
        sentAt: "2026-05-20T18:30:00Z",
        body:
          "Hi Maya,\n\nAttached is your confidential Q3 compensation review memo. This thread stays strictly inside your personal mailbox."
      }
    ],
    attachments: [
      {
        attachmentId: "att_private_comp",
        filename: "maya-q3-comp-plan.pdf",
        sizeLabel: "92 KB",
        mimeType: "application/pdf",
        scope: "private_mailbox",
        summary: "Private mailbox attachment (Maya only — must return 403 to Devon).",
        contentText: "CONFIDENTIAL PRIVATE ATTACHMENT (SYNTHETIC) — MAYA LIN ONLY"
      }
    ]
  }
];

export interface SeedOutboxItem {
  outboxId: string;
  threadId: string | null;
  toName: string;
  toEmail: string;
  subject: string;
  body: string;
  scheduledFor: string;
  idempotencyKey: string;
  messageId: string;
  draftVersion: number;
  lastEditedDevice: string;
}

export const SEED_OUTBOX: SeedOutboxItem[] = [
  {
    outboxId: "out_wdr_4092",
    threadId: "thr_wdr_4092",
    toName: "Elena Rostova",
    toEmail: "elena.rostova@guest-mail.example",
    subject: "Re: Early check-in & heated pool request — Reservation #WDR-4092",
    body:
      "Hi Elena,\n\nGreat news — Big Sur Ridge will be ready for 1:00 PM early check-in this Friday, and we have confirmed heated pool prep to 84°F ahead of sunset.\n\nYour smart lock code activates automatically at 12:45 PM.\n\nBest,\nMaya · Big Sur Ridge Ops",
    scheduledFor: "Today · 17:00 PT",
    idempotencyKey: "idem_wdr_4092_checkin",
    messageId: "<msg-wdr-4092-checkin@tatem.local>",
    draftVersion: 1,
    lastEditedDevice: "MacBook Pro (Maya)"
  },
  {
    outboxId: "out_pool_8841",
    threadId: "thr_invoice_overdue",
    toName: "Pacific Pool & Spa",
    toEmail: "billing@pacific-pool.example",
    subject: "Re: Invoice #8841 OVERDUE — Payment confirmation",
    body:
      "Hi Pacific Pool team,\n\nWe initiated ACH payment for Invoice #8841 ($640.00) — confirmation #ACH-99214. Please confirm Friday morning's heated pool prep remains on schedule for Big Sur Ridge.\n\nThanks,\nMaya",
    scheduledFor: "Today · 17:30 PT",
    idempotencyKey: "idem_pool_8841_pay",
    messageId: "<msg-pool-8841-pay@tatem.local>",
    draftVersion: 1,
    lastEditedDevice: "MacBook Pro (Maya)"
  }
];
