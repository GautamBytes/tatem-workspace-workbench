export type OperatorId = "maya" | "devon";

export type SplitId = "important" | "team" | "finance";

export type WorkspaceView = "handoffs" | "outbox" | "rules";

export type OutboxStatus =
  | "SCHEDULED"
  | "SENDING"
  | "CHECKING_DELIVERY"
  | "NEEDS_REVIEW"
  | "SENT"
  | "CANCELLED";

export type OutboxFaultMode = "clean" | "drop_ack_after_accept" | "uncertain_timeout";

export interface OperatorProfile {
  id: OperatorId;
  name: string;
  role: string;
  email: string;
  initials: string;
}

export interface ThreadMessage {
  messageId: string;
  threadId: string;
  senderName: string;
  senderEmail: string;
  isOutbound: boolean;
  sentAt: string;
  body: string;
}

export interface ThreadAttachment {
  attachmentId: string;
  threadId: string;
  filename: string;
  sizeLabel: string;
  mimeType: string;
  scope: "shared_thread" | "private_mailbox";
  summary: string;
}

export interface InternalNote {
  noteId: string;
  threadId: string;
  authorId: OperatorId;
  authorName: string;
  body: string;
  source: "manual" | "converted_draft";
  createdAt: string;
}

export interface OperatorDraft {
  threadId: string;
  operatorId: OperatorId;
  body: string;
  draftRevision: number;
  updatedAt: string;
  savedOffline: boolean;
}

export interface ThreadShareState {
  threadId: string;
  mailboxOwnerId: OperatorId;
  sharedWith: OperatorId[];
  revokedOperators: OperatorId[];
  ownerId: OperatorId | null;
  claimVersion: number;
  claimedAt: string | null;
}

export interface HandoffAuditEvent {
  eventId: string;
  threadId: string;
  actorId: OperatorId;
  action:
    | "SHARED"
    | "CLAIMED"
    | "CLAIM_CONFLICT"
    | "SEND_BLOCKED"
    | "DRAFT_CONVERTED_TO_NOTE"
    | "TOOK_OVER"
    | "REPLIED"
    | "REVOKED"
    | "RESTORED_ACCESS"
    | "MANUAL_SPLIT_MOVE";
  detail: string;
  claimVersion: number;
  createdAt: string;
}

export interface ThreadItem {
  threadId: string;
  split: SplitId;
  originalSplit: SplitId;
  splitRevision: number;
  subject: string;
  senderName: string;
  senderEmail: string;
  snippet: string;
  receivedAt: string;
  unread: boolean;
  reservationCode: string | null;
  propertyName: string | null;
  rfcHeaders: Record<string, string>;
  messages: ThreadMessage[];
  attachments: ThreadAttachment[];
  notes: InternalNote[];
  share: ThreadShareState;
  drafts: Partial<Record<OperatorId, OperatorDraft>>;
  draftRevisions: Partial<Record<OperatorId, number>>;
  auditTrail: HandoffAuditEvent[];
}

export interface OutboxAttempt {
  attemptId: string;
  outboxId: string;
  submittedVersion: number;
  submittedSubject: string;
  submittedBody: string;
  idempotencyKey: string;
  messageId: string;
  deviceId: string;
  outcome: "ACCEPTED_ACKED" | "DROPPED_PRE_ACK" | "TIMED_OUT_UNCERTAIN";
  createdAt: string;
}

export interface OutboxEvent {
  eventId: string;
  outboxId: string;
  eventType: string;
  detail: string;
  deviceId: string;
  draftVersion: number;
  createdAt: string;
}

export interface OutboxItem {
  outboxId: string;
  threadId: string | null;
  toName: string;
  toEmail: string;
  subject: string;
  body: string;
  scheduledFor: string;
  status: OutboxStatus;
  idempotencyKey: string;
  messageId: string;
  draftVersion: number;
  inFlightVersion: number | null;
  deliveredVersion: number | null;
  deliveredBody: string | null;
  lastEditedDevice: string;
  attemptCount: number;
  lastError: string | null;
  updatedAt: string;
  attempts: OutboxAttempt[];
  events: OutboxEvent[];
}

export interface ProviderSentRecord {
  providerMessageId: string;
  idempotencyKey: string;
  messageId: string;
  toEmail: string;
  subject: string;
  body: string;
  draftVersion: number;
  acceptedAt: string;
}

export interface RulePredicate {
  id: string;
  kind: "route_match" | "exception_keep";
  field: "subject_or_body" | "header" | "sender";
  terms: string[];
  label: string;
}

export interface CompiledRuleAst {
  ruleName: string;
  plainEnglish: string;
  targetSplit: SplitId;
  fallbackKeepSplit: SplitId;
  matchPredicates: RulePredicate[];
  exceptionPredicates: RulePredicate[];
  precedenceNote: string;
}

export interface RuleThreadMatch {
  threadId: string;
  subject: string;
  senderName: string;
  fromSplit: SplitId;
  toSplit: SplitId;
  fromSplitRevision: number;
  outcome: "MOVE" | "PROTECTED_BY_EXCEPTION" | "UNCHANGED";
  matchedCue: string | null;
  exceptionCue: string | null;
  reason: string;
}

export interface RulePreviewResult {
  ast: CompiledRuleAst;
  planHash: string;
  evalTimeMs: number;
  movedThreads: RuleThreadMatch[];
  protectedThreads: RuleThreadMatch[];
  unchangedCount: number;
  warning: string | null;
}

export interface RecordedRuleMove {
  threadId: string;
  subject: string;
  previousSplit: SplitId;
  resultingSplit: SplitId;
  postMoveRevision: number;
}

export interface SavedInboxRule {
  ruleId: string;
  revision: number;
  ast: CompiledRuleAst;
  moves: RecordedRuleMove[];
  movedCount: number;
  protectedCount: number;
  appliedAt: string;
  undoneAt: string | null;
  restoredCount: number | null;
  skippedCount: number | null;
  legacyUnsafeUndo: boolean;
}

export interface RuleUndoResult {
  undone: SavedInboxRule;
  restoredCount: number;
  skippedCount: number;
  restoredThreadIds: string[];
  skippedThreadIds: string[];
  message: string;
}

export interface WorkspaceStateResponse {
  workspaceId: string;
  schemaVersion: number;
  activeOperator: OperatorId;
  operators: Record<OperatorId, OperatorProfile>;
  threads: ThreadItem[];
  privateMailboxAttachmentId: string;
  privateMailboxAttachmentName: string;
  outbox: OutboxItem[];
  providerSentLog: ProviderSentRecord[];
  savedRules: SavedInboxRule[];
  canUndoRule: boolean;
  stats: {
    importantCount: number;
    teamCount: number;
    financeCount: number;
    pendingOutboxCount: number;
    activeRulesCount: number;
  };
}
