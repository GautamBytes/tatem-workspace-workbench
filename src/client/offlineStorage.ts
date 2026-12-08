import type { OperatorId, WorkspaceStateResponse } from "../shared/types.js";

export const DEFAULT_WORKSPACE_ID = "tatem-bigsur-ops-v1";
const DEVICE_KEY = "tatem_wb:device_id";
const OPERATOR_KEY = "tatem_wb:active_operator";

export interface ConflictServerDraft {
  body: string;
  draftRevision: number;
  updatedAt: string;
}

export interface StoredLocalDraft {
  workspaceId: string;
  deviceId: string;
  operatorId: OperatorId;
  threadId: string;
  body: string;
  updatedAt: string;
  syncState: "pending" | "synced" | "conflict";
  baseServerRevision: number;
  localEditSeq: number;
  ackedEditSeq: number;
  conflictServerDraft: ConflictServerDraft | null;
  conflictServerRevision?: number | null;
}

export function getOrCreateDeviceId(): string {
  try {
    let id = window.localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = `dev_${Math.random().toString(36).slice(2, 10)}`;
      window.localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return "dev_fallback";
  }
}

export function getSavedOperator(): OperatorId {
  try {
    const raw = window.localStorage.getItem(OPERATOR_KEY);
    return raw === "devon" ? "devon" : "maya";
  } catch {
    return "maya";
  }
}

export function saveActiveOperator(operator: OperatorId): void {
  try {
    window.localStorage.setItem(OPERATOR_KEY, operator);
  } catch {
    // ignore storage quota errors
  }
}

export function draftStorageKey(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  threadId: string
): string {
  return `tatem_wb:${workspaceId}:${deviceId}:${operatorId}:draft:${threadId}`;
}

export function readLocalDraft(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  threadId: string
): StoredLocalDraft | null {
  try {
    const raw = window.localStorage.getItem(
      draftStorageKey(workspaceId, deviceId, operatorId, threadId)
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredLocalDraft>;
    if (!parsed || typeof parsed.body !== "string") return null;
    return {
      workspaceId: parsed.workspaceId ?? workspaceId,
      deviceId: parsed.deviceId ?? deviceId,
      operatorId: parsed.operatorId ?? operatorId,
      threadId: parsed.threadId ?? threadId,
      body: parsed.body,
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
      syncState:
        parsed.syncState === "synced" || parsed.syncState === "conflict"
          ? parsed.syncState
          : "pending",
      baseServerRevision: Number(parsed.baseServerRevision ?? 0),
      localEditSeq: Number(parsed.localEditSeq ?? 1),
      ackedEditSeq: Number(parsed.ackedEditSeq ?? 0),
      conflictServerDraft: parsed.conflictServerDraft ?? null,
      conflictServerRevision:
        parsed.conflictServerRevision === undefined ? null : parsed.conflictServerRevision
    };
  } catch {
    return null;
  }
}

/**
 * Records a new local user edit as strictly "pending", preserving the baseServerRevision
 * it was branched from so atomic CAS can detect concurrent edits from another device.
 */
export function recordPendingLocalDraft(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  threadId: string,
  body: string,
  fallbackBaseServerRevision: number
): StoredLocalDraft | null {
  const key = draftStorageKey(workspaceId, deviceId, operatorId, threadId);
  const existing = readLocalDraft(workspaceId, deviceId, operatorId, threadId);

  if (!body.trim()) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // ignore
    }
    return null;
  }

  // Keep existing baseServerRevision if already pending/conflict; otherwise branch from latest known server rev
  const baseServerRevision =
    existing && (existing.syncState === "pending" || existing.syncState === "conflict")
      ? existing.baseServerRevision
      : existing
        ? Math.max(existing.baseServerRevision, fallbackBaseServerRevision)
        : fallbackBaseServerRevision;

  const next: StoredLocalDraft = {
    workspaceId,
    deviceId,
    operatorId,
    threadId,
    body,
    updatedAt: new Date().toISOString(),
    syncState: "pending",
    baseServerRevision,
    localEditSeq: (existing?.localEditSeq ?? 0) + 1,
    ackedEditSeq: existing?.ackedEditSeq ?? 0,
    conflictServerDraft: existing?.conflictServerDraft ?? null,
    conflictServerRevision: existing?.conflictServerRevision ?? null
  };

  try {
    window.localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

/**
 * Acknowledges an earlier save request ONLY for its exact localEditSeq.
 * If the user typed a newer local edit while the request was in flight (current.localEditSeq > ackedSeq),
 * this NEVER clears the newer pending edit!
 */
export function acknowledgeLocalDraft(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  threadId: string,
  ackedSeq: number,
  serverDraftRevision: number
): StoredLocalDraft | null {
  const current = readLocalDraft(workspaceId, deviceId, operatorId, threadId);
  if (!current) return null;

  const hasNewerLocalEdit = current.localEditSeq > ackedSeq;
  const next: StoredLocalDraft = {
    ...current,
    baseServerRevision: Math.max(current.baseServerRevision, serverDraftRevision),
    ackedEditSeq: Math.max(current.ackedEditSeq, ackedSeq),
    syncState: hasNewerLocalEdit ? "pending" : "synced",
    conflictServerDraft: hasNewerLocalEdit ? current.conflictServerDraft : null,
    conflictServerRevision: hasNewerLocalEdit ? current.conflictServerRevision ?? null : null
  };

  try {
    window.localStorage.setItem(
      draftStorageKey(workspaceId, deviceId, operatorId, threadId),
      JSON.stringify(next)
    );
  } catch {
    // ignore
  }
  return next;
}

/**
 * Preserves BOTH the device's pending draft and the newer server draft when CAS returns 409 DRAFT_CONFLICT.
 */
export function markLocalDraftConflict(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  threadId: string,
  serverDraft: ConflictServerDraft | null,
  currentServerRevision?: number | null
): StoredLocalDraft | null {
  const current = readLocalDraft(workspaceId, deviceId, operatorId, threadId);
  if (!current) return null;

  const next: StoredLocalDraft = {
    ...current,
    syncState: "conflict",
    conflictServerDraft: serverDraft,
    conflictServerRevision:
      currentServerRevision ?? serverDraft?.draftRevision ?? current.conflictServerRevision ?? null
  };

  try {
    window.localStorage.setItem(
      draftStorageKey(workspaceId, deviceId, operatorId, threadId),
      JSON.stringify(next)
    );
  } catch {
    // ignore
  }
  return next;
}

/**
 * Adopts the server's newer draft cleanly (used when local draft was already synced or user chooses Keep Server Draft).
 */
export function adoptServerDraft(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  threadId: string,
  serverBody: string,
  serverDraftRevision: number
): StoredLocalDraft {
  const existing = readLocalDraft(workspaceId, deviceId, operatorId, threadId);
  const seq = (existing?.localEditSeq ?? 0) + 1;
  const next: StoredLocalDraft = {
    workspaceId,
    deviceId,
    operatorId,
    threadId,
    body: serverBody,
    updatedAt: new Date().toISOString(),
    syncState: "synced",
    baseServerRevision: serverDraftRevision,
    localEditSeq: seq,
    ackedEditSeq: seq,
    conflictServerDraft: null,
    conflictServerRevision: null
  };

  try {
    window.localStorage.setItem(
      draftStorageKey(workspaceId, deviceId, operatorId, threadId),
      JSON.stringify(next)
    );
  } catch {
    // ignore
  }
  return next;
}

export function clearLocalDraft(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  threadId: string
): void {
  try {
    window.localStorage.removeItem(draftStorageKey(workspaceId, deviceId, operatorId, threadId));
  } catch {
    // ignore
  }
}

export function loadAllLocalDrafts(
  workspaceId: string,
  deviceId: string
): Record<string, StoredLocalDraft> {
  const result: Record<string, StoredLocalDraft> = {};
  try {
    const prefix = `tatem_wb:${workspaceId}:${deviceId}:`;
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(prefix) || !key.includes(":draft:")) continue;
      const parts = key.slice(prefix.length).split(":draft:");
      const opId = parts[0] as OperatorId;
      const threadId = parts[1];
      if (!opId || !threadId) continue;
      const entry = readLocalDraft(workspaceId, deviceId, opId, threadId);
      if (entry) {
        result[`${entry.threadId}:${entry.operatorId}`] = entry;
      }
    }
  } catch {
    // ignore
  }
  return result;
}

export function clearAllLocalDrafts(workspaceId: string, deviceId: string): void {
  try {
    const prefix = `tatem_wb:${workspaceId}:${deviceId}:`;
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key && key.startsWith(prefix) && key.includes(":draft:")) {
        toRemove.push(key);
      }
    }
    toRemove.forEach((k) => window.localStorage.removeItem(k));
  } catch {
    // ignore
  }
}

function cachedStateKey(workspaceId: string, deviceId: string, operatorId: OperatorId): string {
  return `tatem_wb:${workspaceId}:${deviceId}:${operatorId}:cached_state`;
}

export function saveCachedWorkspaceState(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId,
  state: WorkspaceStateResponse
): void {
  try {
    window.localStorage.setItem(
      cachedStateKey(workspaceId, deviceId, operatorId),
      JSON.stringify(state)
    );
  } catch {
    // ignore
  }
}

export function loadCachedWorkspaceState(
  workspaceId: string,
  deviceId: string,
  operatorId: OperatorId
): WorkspaceStateResponse | null {
  try {
    const raw = window.localStorage.getItem(cachedStateKey(workspaceId, deviceId, operatorId));
    if (!raw) return null;
    return JSON.parse(raw) as WorkspaceStateResponse;
  } catch {
    return null;
  }
}
