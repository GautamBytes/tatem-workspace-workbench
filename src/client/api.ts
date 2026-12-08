import type {
  CompiledRuleAst,
  OperatorId,
  OutboxFaultMode,
  OutboxItem,
  RulePreviewResult,
  RuleUndoResult,
  SavedInboxRule,
  SplitId,
  ThreadAttachment,
  ThreadItem,
  WorkspaceStateResponse
} from "../shared/types.js";

export class ApiError extends Error {
  status: number;
  code: string;
  details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(
  url: string,
  operator: OperatorId,
  options: RequestInit = {}
): Promise<T> {
  const headers: Record<string, string> = {
    "x-tatem-operator": operator,
    ...(options.body ? { "content-type": "application/json" } : {})
  };
  const res = await fetch(url, { ...options, headers });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(data.code ?? "REQUEST_FAILED"),
      String(data.error ?? `Request failed (${res.status})`),
      data
    );
  }
  return data as T;
}

export function fetchWorkspaceState(operator: OperatorId): Promise<WorkspaceStateResponse> {
  return request<WorkspaceStateResponse>("/api/state", operator);
}

export function resetWorkspace(
  operator: OperatorId
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request("/api/reset", operator, { method: "POST" });
}

export function moveThreadSplitApi(
  operator: OperatorId,
  threadId: string,
  targetSplit: SplitId
): Promise<{ message: string; thread: ThreadItem; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/move`, operator, {
    method: "POST",
    body: JSON.stringify({ targetSplit })
  });
}

export function claimThread(
  operator: OperatorId,
  threadId: string,
  expectedClaimVersion?: number,
  assignTo?: OperatorId
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/claim`, operator, {
    method: "POST",
    body: JSON.stringify({ expectedClaimVersion, assignTo })
  });
}

export function takeOverThread(
  operator: OperatorId,
  threadId: string
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/takeover`, operator, {
    method: "POST"
  });
}

export function shareThreadAccess(
  operator: OperatorId,
  threadId: string,
  targetOperatorId: OperatorId
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/share`, operator, {
    method: "POST",
    body: JSON.stringify({ targetOperatorId })
  });
}

export function revokeThreadAccess(
  operator: OperatorId,
  threadId: string,
  targetOperatorId: OperatorId
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/revoke`, operator, {
    method: "POST",
    body: JSON.stringify({ targetOperatorId })
  });
}

export function addNote(
  operator: OperatorId,
  threadId: string,
  body: string
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/notes`, operator, {
    method: "POST",
    body: JSON.stringify({ body })
  });
}

export function saveDraft(
  operator: OperatorId,
  threadId: string,
  body: string,
  savedOffline: boolean,
  expectedDraftRevision?: number
): Promise<{ message: string; draftRevision: number; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/draft`, operator, {
    method: "POST",
    body: JSON.stringify({ body, savedOffline, expectedDraftRevision })
  });
}

export function convertDraftToNoteApi(
  operator: OperatorId,
  threadId: string,
  body?: string,
  expectedDraftRevision?: number
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/draft/convert-to-note`, operator, {
    method: "POST",
    body: JSON.stringify({ body, expectedDraftRevision })
  });
}

export function sendReplyApi(
  operator: OperatorId,
  threadId: string,
  body: string,
  expectedDraftRevision?: number
): Promise<{ message: string; state: WorkspaceStateResponse }> {
  return request(`/api/threads/${encodeURIComponent(threadId)}/reply`, operator, {
    method: "POST",
    body: JSON.stringify({ body, expectedDraftRevision })
  });
}

export async function probeAttachment(
  operator: OperatorId,
  attachmentId: string
): Promise<{
  status: number;
  ok: boolean;
  attachment?: ThreadAttachment & { contentText: string };
  code?: string;
  error?: string;
}> {
  const res = await fetch(`/api/attachments/${encodeURIComponent(attachmentId)}`, {
    headers: { "x-tatem-operator": operator }
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    return {
      status: res.status,
      ok: false,
      code: String(data.code ?? "FORBIDDEN"),
      error: String(data.error ?? "Access denied")
    };
  }
  return {
    status: res.status,
    ok: true,
    attachment: data.attachment as ThreadAttachment & { contentText: string }
  };
}

export function editOutboxApi(
  operator: OperatorId,
  outboxId: string,
  body: string,
  deviceId: string,
  expectedVersion?: number,
  scheduledFor?: string
): Promise<{ message: string; item: OutboxItem; state: WorkspaceStateResponse }> {
  return request(`/api/outbox/${encodeURIComponent(outboxId)}/edit`, operator, {
    method: "POST",
    body: JSON.stringify({ body, deviceId, expectedVersion, scheduledFor })
  });
}

export function dispatchOutboxApi(
  operator: OperatorId,
  outboxId: string,
  faultMode: OutboxFaultMode,
  deviceId?: string,
  expectedVersion?: number
): Promise<{ message: string; item: OutboxItem; state: WorkspaceStateResponse }> {
  return request(`/api/outbox/${encodeURIComponent(outboxId)}/dispatch`, operator, {
    method: "POST",
    body: JSON.stringify({ faultMode, deviceId, expectedVersion })
  });
}

export function reconcileOutboxApi(
  operator: OperatorId,
  outboxId: string,
  providerReachable = true
): Promise<{ message: string; item: OutboxItem; state: WorkspaceStateResponse }> {
  return request(`/api/outbox/${encodeURIComponent(outboxId)}/reconcile`, operator, {
    method: "POST",
    body: JSON.stringify({ providerReachable })
  });
}

export function retryOutboxApi(
  operator: OperatorId,
  outboxId: string
): Promise<{ message: string; item: OutboxItem; state: WorkspaceStateResponse }> {
  return request(`/api/outbox/${encodeURIComponent(outboxId)}/retry`, operator, {
    method: "POST"
  });
}

export function previewRuleApi(
  operator: OperatorId,
  plainEnglish: string,
  ast?: CompiledRuleAst
): Promise<{ preview: RulePreviewResult }> {
  return request("/api/rules/preview", operator, {
    method: "POST",
    body: JSON.stringify({ plainEnglish, ast })
  });
}

export function applyRuleApi(
  operator: OperatorId,
  plainEnglish: string,
  expectedPlanHash: string,
  ast?: CompiledRuleAst
): Promise<{
  message: string;
  rule: SavedInboxRule;
  preview: RulePreviewResult;
  state: WorkspaceStateResponse;
}> {
  return request("/api/rules/apply", operator, {
    method: "POST",
    body: JSON.stringify({ plainEnglish, expectedPlanHash, ast })
  });
}

export function undoRuleApi(
  operator: OperatorId
): Promise<RuleUndoResult & { state: WorkspaceStateResponse }> {
  return request("/api/rules/undo", operator, {
    method: "POST"
  });
}
