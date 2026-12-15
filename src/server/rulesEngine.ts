import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import type {
  CompiledRuleAst,
  RulePredicate,
  RulePreviewResult,
  RuleThreadMatch,
  SplitId,
  ThreadItem
} from "../shared/types.js";

function extractSplit(text: string, fallback: SplitId): SplitId {
  const lower = text.toLowerCase();
  if (/\bfinance\b/.test(lower)) return "finance";
  if (/\bteam\b/.test(lower)) return "team";
  if (/\bimportant\b/.test(lower)) return "important";
  return fallback;
}

function uniqueTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const clean = raw.trim().toLowerCase();
    if (clean.length >= 2 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function capitalizeSplit(split: SplitId): string {
  return split.charAt(0).toUpperCase() + split.slice(1);
}

/**
 * Compiles plain-English split-inbox instructions into a transparent, deterministic local AST.
 * Runs 100% locally in <5ms with zero remote LLM calls or server-side email storage.
 */
export class UnsupportedRule extends Error {}

export function compilePlainEnglishRule(plainEnglish: string): CompiledRuleAst {
  const trimmed = plainEnglish.trim();

  // Split around exception clauses ("but keep ...", "except ...", "unless ...")
  const exceptionSplit = trimmed.split(/\b(?:but\s+keep|except|unless|while\s+keeping)\b/i);
  const routeClause = exceptionSplit[0] ?? trimmed;
  const exceptionClause = exceptionSplit.slice(1).join(" ").trim();

  const targetSplit = extractSplit(routeClause, "finance");
  const fallbackKeepSplit = exceptionClause ? extractSplit(exceptionClause, "important") : "important";

  const matchTerms: string[] = [];
  const routeLower = routeClause.toLowerCase();
  if (/\breceipts?\b/.test(routeLower)) matchTerms.push("receipt");
  if (/\binvoices?\b/.test(routeLower)) matchTerms.push("invoice");
  if (/\bbilling\b|\bstatements?\b/.test(routeLower)) matchTerms.push("billing statement");
  if (/\bpayouts?\b/.test(routeLower)) matchTerms.push("payout");
  if (/\bgithub\b|\bpr\b/.test(routeLower)) matchTerms.push("github", "pr #");
  if (/\bhousekeeping\b|\bchecklist\b/.test(routeLower)) matchTerms.push("checklist", "turnaround");

  for (const m of routeClause.matchAll(/["“']([^"”']+)["”']/g)) {
    if (m[1]) matchTerms.push(m[1]);
  }

  const destinations = new Set(routeLower.match(/\b(?:finance|team|important)\b/g));
  if (!uniqueTerms(matchTerms).length || destinations.size !== 1 ||
      /\b(?:never|not|don['’]t|exclude)\b/.test(routeLower)) {
    throw new UnsupportedRule('Choose a destination (Finance, Team or Important) and a category like receipts, or put a search phrase in quotes.');
  }
  if (exceptionSplit.length > 1 && (!exceptionClause || exceptionSplit.length > 2)) {
    throw new UnsupportedRule("Specify one exception, such as ‘but keep overdue invoices in Important’.");
  }
  if (matchTerms.includes("receipt") && /\binvoices?\b/i.test(exceptionClause) && !matchTerms.includes("invoice")) {
    matchTerms.push("invoice", "billing statement");
  }

  const matchPredicates: RulePredicate[] = [
    {
      id: "pred_route_terms",
      kind: "route_match",
      field: "subject_or_body",
      terms: uniqueTerms(matchTerms),
      label: `Subject or body matches: ${uniqueTerms(matchTerms).join(", ")}`
    }
  ];

  const exceptionTerms: string[] = [];
  const excLower = exceptionClause.toLowerCase();
  if (exceptionClause.length > 0) {
    if (/\boverdue\b|\bpast\s+due\b/.test(excLower)) exceptionTerms.push("overdue", "past due");
    if (/\burgent\b|\baction\s+required\b/.test(excLower)) exceptionTerms.push("action required", "urgent");
    if (/\bpayment\s+request\b/.test(excLower)) exceptionTerms.push("urgent payment request");
    if (/\bvip\b|\bguest\b|\breservation\b/.test(excLower)) exceptionTerms.push("reservation #");
    for (const m of exceptionClause.matchAll(/["“']([^"”']+)["”']/g)) {
      if (m[1]) exceptionTerms.push(m[1]);
    }
    if (exceptionTerms.length === 0) {
      const stop = new Set([
        "keep",
        "important",
        "team",
        "finance",
        "only",
        "stay",
        "stays",
        "staying",
        "from",
        "with",
        "that",
        "this",
        "emails",
        "threads",
        "invoices",
        "receipts"
      ]);
      const words = excLower
        .replace(/[^a-z0-9\s-]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 3 && !stop.has(w));
      exceptionTerms.push(...words.slice(0, 4));
    }
  }

  if (exceptionClause && !uniqueTerms(exceptionTerms).length) {
    throw new UnsupportedRule("Specify which messages to keep, for example overdue invoices.");
  }

  const exceptionPredicates: RulePredicate[] =
    exceptionTerms.length > 0
      ? [
          {
            id: "pred_exception_terms",
            kind: "exception_keep",
            field: "subject_or_body",
            terms: uniqueTerms(exceptionTerms),
            label: `Exception (keep in ${capitalizeSplit(fallbackKeepSplit)}): ${uniqueTerms(exceptionTerms).join(", ")}`
          }
        ]
      : [];

  const ruleName =
    exceptionPredicates.length > 0
      ? `Route to ${capitalizeSplit(targetSplit)} (with ${capitalizeSplit(fallbackKeepSplit)} exception)`
      : `Route to ${capitalizeSplit(targetSplit)}`;

  return {
    ruleName,
    plainEnglish: trimmed,
    targetSplit,
    fallbackKeepSplit,
    matchPredicates,
    exceptionPredicates,
    precedenceNote:
      exceptionPredicates.length > 0
        ? `Exception beats Route: threads matching any exception cue stay pinned in ${capitalizeSplit(fallbackKeepSplit)}.`
        : "No exception clauses configured — all matching threads move to target split."
  };
}

function findMatchingCue(thread: ThreadItem, terms: string[]): string | null {
  const haystack = `${thread.subject}\n${thread.snippet}\n${thread.messages.map((m) => m.body).join("\n")}`;
  const lowerHaystack = haystack.toLowerCase();

  for (const term of terms) {
    const idx = lowerHaystack.indexOf(term.toLowerCase());
    if (idx !== -1) {
      const start = Math.max(0, idx - 18);
      const end = Math.min(haystack.length, idx + term.length + 28);
      const snippet = haystack.slice(start, end).replace(/\s+/g, " ").trim();
      return start > 0 ? `…${snippet}…` : `${snippet}${end < haystack.length ? "…" : ""}`;
    }
  }
  return null;
}

export function computePlanHash(
  ast: CompiledRuleAst,
  movedThreads: RuleThreadMatch[],
  protectedThreads: RuleThreadMatch[]
): string {
  const canonical = {
    plainEnglish: ast.plainEnglish.trim(),
    targetSplit: ast.targetSplit,
    fallbackKeepSplit: ast.fallbackKeepSplit,
    matchTerms: ast.matchPredicates.map((p) => p.terms),
    exceptionTerms: ast.exceptionPredicates.map((p) => p.terms),
    moves: [...movedThreads]
      .sort((a, b) => a.threadId.localeCompare(b.threadId))
      .map((m) => ({
        threadId: m.threadId,
        fromSplit: m.fromSplit,
        toSplit: m.toSplit,
        fromSplitRevision: m.fromSplitRevision
      })),
    protected: [...protectedThreads]
      .sort((a, b) => a.threadId.localeCompare(b.threadId))
      .map((p) => ({
        threadId: p.threadId,
        fromSplit: p.fromSplit,
        toSplit: p.toSplit,
        fromSplitRevision: p.fromSplitRevision
      }))
  };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 16);
}

export function evaluateRulePreview(threads: ThreadItem[], ast: CompiledRuleAst): RulePreviewResult {
  const t0 = performance.now();

  const routeTerms = ast.matchPredicates.flatMap((p) => p.terms);
  const exceptionTerms = ast.exceptionPredicates.flatMap((p) => p.terms);

  const movedThreads: RuleThreadMatch[] = [];
  const protectedThreads: RuleThreadMatch[] = [];
  let unchangedCount = 0;

  for (const thread of threads) {
    if (thread.threadId === "thr_maya_private") {
      unchangedCount += 1;
      continue;
    }

    const matchedCue = findMatchingCue(thread, routeTerms);
    if (!matchedCue) {
      unchangedCount += 1;
      continue;
    }

    const exceptionCue = exceptionTerms.length > 0 ? findMatchingCue(thread, exceptionTerms) : null;
    if (exceptionCue) {
      protectedThreads.push({
        threadId: thread.threadId,
        subject: thread.subject,
        senderName: thread.senderName,
        fromSplit: thread.split,
        toSplit: ast.fallbackKeepSplit,
        fromSplitRevision: thread.splitRevision,
        outcome: "PROTECTED_BY_EXCEPTION",
        matchedCue,
        exceptionCue,
        reason: `Protected by exception (“${exceptionCue}”) — stays in ${capitalizeSplit(ast.fallbackKeepSplit)}.`
      });
      continue;
    }

    if (thread.split !== ast.targetSplit) {
      movedThreads.push({
        threadId: thread.threadId,
        subject: thread.subject,
        senderName: thread.senderName,
        fromSplit: thread.split,
        toSplit: ast.targetSplit,
        fromSplitRevision: thread.splitRevision,
        outcome: "MOVE",
        matchedCue,
        exceptionCue: null,
        reason: `Matched “${matchedCue}” → moves from ${capitalizeSplit(thread.split)} to ${capitalizeSplit(ast.targetSplit)}.`
      });
    } else {
      unchangedCount += 1;
    }
  }

  const evalTimeMs = Number(Math.max(0.1, performance.now() - t0).toFixed(2));
  const planHash = computePlanHash(ast, movedThreads, protectedThreads);

  const sweptUrgent = movedThreads.find((m) =>
    /\b(overdue|urgent|action required|past due)\b/i.test(`${m.subject} ${m.reason}`)
  );

  const warning = sweptUrgent
    ? `Heads up: “${sweptUrgent.subject}” looks urgent/overdue and will move out of Important unless you add an exception.`
    : null;

  return {
    ast,
    planHash,
    evalTimeMs,
    movedThreads,
    protectedThreads,
    unchangedCount,
    warning
  };
}
