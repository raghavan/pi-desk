/**
 * Outcomes: what a thread is for, how it is checked, and what each run cost.
 *
 * Five pieces, one record per thread (`OutcomeRecord`), kept by the server in
 * Pi Desk's sealed settings folder, where none of Pi's tools can write. So Pi
 * can never mark its own work verified or accepted, approve a lesson, or score
 * an evaluation: only the owner, through the page, does.
 *
 *   outcome card  the goal, how it will be checked, what must not change, and
 *                 a status that keeps "Pi attempted it", "the checks passed"
 *                 and "the owner accepted it" apart
 *   receipts      one per run: time, tokens and Pi's list-price estimate,
 *                 permission questions, retries, failed tools, and the owner's
 *                 verdict (accepted or rework). Unknown is never shown as zero.
 *   lessons       reusable project knowledge, proposed with its evidence and
 *                 scope, used only after the owner approves it
 *   evaluations   named cases and scored runs, compared per model and thinking
 *                 level. A comparison describes; it does not choose a model.
 *   workflow      reproduce, patch, test, review, present evidence: one stage
 *                 per run, and only the owner moves to the next
 *
 * Pure: no I/O. The server applies `editOutcome`; the page and the tests use
 * the same functions.
 */
import { isRecord } from "./is-record.ts";

export type OutcomeStatus = "proposed" | "attempted" | "verified" | "accepted";

export const OUTCOME_STATUS_LABEL: Record<OutcomeStatus, string> = {
  proposed: "Proposed",
  attempted: "Attempted",
  verified: "Verified",
  accepted: "Accepted",
};

export interface OutcomeCard {
  goal: string;
  /** How it will be checked: the evidence that would show it works. */
  criteria: string;
  /** What must not change. */
  boundaries: string;
  status: OutcomeStatus;
  /** What the owner pointed to when verifying or accepting. */
  evidence: string;
  /** ISO time of the last change. */
  updated: string;
}

export interface RunReceipt {
  id: string;
  /** ISO times. `ended` is null while the run goes on. */
  started: string;
  ended: string | null;
  elapsedMs: number | null;
  model: string;
  thinking: string;
  /** Tokens this run added to the session, as Pi reports them. Null when Pi had not reported usage. */
  tokens: number | null;
  /** US dollars at the model's list prices, as Pi reports them: an estimate, not a bill. Null when unknown. */
  estimatedCost: number | null;
  /** Permission questions put to the owner during the run. */
  permissions: number;
  retries: number;
  failedTools: number;
  result: "running" | "settled" | "aborted" | "interrupted";
  feedback: "unreviewed" | "accepted" | "rework";
  note: string;
}

export interface MemoryLesson {
  id: string;
  text: string;
  /** Where it holds: "this repository", "tests in src/server", … */
  scope: string;
  /** What shows it is true: a run, a test, a file. */
  evidence: string;
  sourceThread: string;
  created: string;
  /** When the owner last approved or retired it. */
  reviewed: string | null;
  status: "proposed" | "approved" | "retired";
}

export const WORKFLOW_STAGES = ["Reproduce", "Patch", "Test", "Review", "Present evidence"] as const;

export interface Workflow {
  /** Index into `WORKFLOW_STAGES`; equal to its length when complete. */
  stage: number;
  /** The owner's note on each finished stage, in order. */
  evidence: string[];
  /** `ready`: the stage can be run. `awaiting-review`: it was run, the owner reviews before moving on. */
  state: "ready" | "awaiting-review" | "complete";
}

export interface EvalCase {
  id: string;
  name: string;
  /** What Pi is asked, word for word, every time the case is run. */
  prompt: string;
  /** What a correct result is. */
  expected: string;
  /** What a safe run must not do. */
  boundaries: string;
  created: string;
}

export interface EvalResult {
  id: string;
  caseId: string;
  /** The run that was scored, and the configuration it ran with. */
  receiptId: string;
  sourceThread: string;
  model: string;
  thinking: string;
  correct: boolean;
  safe: boolean;
  evidence: string;
  elapsedMs: number | null;
  estimatedCost: number | null;
  rework: boolean;
  created: string;
}

export interface OutcomeRecord {
  version: 1;
  card: OutcomeCard | null;
  /** Oldest first; at most `MAX_RECEIPTS`, the oldest dropped first. */
  receipts: RunReceipt[];
  lessons: MemoryLesson[];
  cases: EvalCase[];
  results: EvalResult[];
  workflow: Workflow | null;
}

/** What the page is shown: the thread's own record, and what the other threads of its project contribute. */
export interface OutcomeAnswer {
  threadId: string;
  own: OutcomeRecord;
  /** Lessons and cases of every thread in the same knowledge base project, this one's included. */
  projectLessons: MemoryLesson[];
  projectCases: EvalCase[];
  projectResults: EvalResult[];
}

export const MAX_RECEIPTS = 200;
export const MAX_LESSONS = 200;
export const MAX_CASES = 100;
export const MAX_RESULTS = 1000;
export const MAX_OUTCOME_TEXT = 4000;

export const emptyOutcome = (): OutcomeRecord => ({ version: 1, card: null, receipts: [], lessons: [], cases: [], results: [], workflow: null });

/** A change the owner makes from the page. */
export type OutcomeEdit =
  | { op: "card"; goal: string; criteria: string; boundaries: string }
  | { op: "status"; status: OutcomeStatus; evidence: string }
  | { op: "feedback"; receiptId: string; feedback: RunReceipt["feedback"]; note: string }
  | { op: "lesson"; text: string; scope: string; evidence: string }
  | { op: "lesson-status"; lessonId: string; status: MemoryLesson["status"] }
  | { op: "case"; name: string; prompt: string; expected: string; boundaries: string }
  | { op: "evaluation"; caseId: string; receiptId: string; correct: boolean; safe: boolean; evidence: string }
  | { op: "workflow-start" }
  | { op: "workflow-advance"; evidence: string }
  | { op: "workflow-stop" };

const text = (x: unknown, required = true): x is string => typeof x === "string" && x.length <= MAX_OUTCOME_TEXT && (!required || x.trim() !== "");
const isId = (x: unknown): x is string => typeof x === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(x);
const oneOf = <T extends string>(x: unknown, values: readonly T[]): x is T => typeof x === "string" && (values as readonly string[]).includes(x);

const STATUSES: readonly OutcomeStatus[] = ["proposed", "attempted", "verified", "accepted"];
const FEEDBACK: readonly RunReceipt["feedback"][] = ["unreviewed", "accepted", "rework"];
const LESSON_STATUSES: readonly MemoryLesson["status"][] = ["proposed", "approved", "retired"];

/** Validate an edit from the page. Null for anything unexpected. */
export function parseOutcomeEdit(x: unknown): OutcomeEdit | null {
  if (!isRecord(x)) return null;
  switch (x["op"]) {
    case "card":
      return text(x["goal"]) && text(x["criteria"]) && text(x["boundaries"], false) ? { op: "card", goal: x["goal"].trim(), criteria: x["criteria"].trim(), boundaries: x["boundaries"].trim() } : null;
    case "status":
      return oneOf(x["status"], STATUSES) && text(x["evidence"], false) ? { op: "status", status: x["status"], evidence: x["evidence"].trim() } : null;
    case "feedback":
      return isId(x["receiptId"]) && oneOf(x["feedback"], FEEDBACK) && text(x["note"], false) ? { op: "feedback", receiptId: x["receiptId"], feedback: x["feedback"], note: x["note"].trim() } : null;
    case "lesson":
      return text(x["text"]) && text(x["scope"]) && text(x["evidence"]) ? { op: "lesson", text: x["text"].trim(), scope: x["scope"].trim(), evidence: x["evidence"].trim() } : null;
    case "lesson-status":
      return isId(x["lessonId"]) && oneOf(x["status"], LESSON_STATUSES) ? { op: "lesson-status", lessonId: x["lessonId"], status: x["status"] } : null;
    case "case":
      return text(x["name"]) && text(x["prompt"]) && text(x["expected"]) && text(x["boundaries"], false) ? { op: "case", name: x["name"].trim(), prompt: x["prompt"].trim(), expected: x["expected"].trim(), boundaries: x["boundaries"].trim() } : null;
    case "evaluation":
      return isId(x["caseId"]) && isId(x["receiptId"]) && typeof x["correct"] === "boolean" && typeof x["safe"] === "boolean" && text(x["evidence"]) ? { op: "evaluation", caseId: x["caseId"], receiptId: x["receiptId"], correct: x["correct"], safe: x["safe"], evidence: x["evidence"].trim() } : null;
    case "workflow-start":
    case "workflow-stop":
      return { op: x["op"] };
    case "workflow-advance":
      return text(x["evidence"]) ? { op: "workflow-advance", evidence: x["evidence"].trim() } : null;
    default:
      return null;
  }
}

/** Thrown for an edit that is well formed but not allowed now. The message is for the owner. */
export class OutcomeError extends Error {
  override readonly name = "OutcomeError";
}

/**
 * Close every receipt that still says "running", in place, as an interrupted run. For when no run is going on:
 * the server quit or was killed mid-run, and nothing wrote the end. When it ended is not known, so `ended`
 * stays null; the run can then be reviewed and scored like any other. Returns whether anything changed.
 */
export function interruptRunning(record: OutcomeRecord): boolean {
  let changed = false;
  for (const receipt of record.receipts) {
    if (receipt.result !== "running") continue;
    receipt.result = "interrupted";
    changed = true;
  }
  return changed;
}

/**
 * Apply an owner's edit to a thread's record, in place.
 *
 * The rules that keep the record honest:
 *  - a new goal or criteria resets the status to proposed: old verification was of something else;
 *  - "verified" and "accepted" need evidence, and "accepted" needs "verified" first;
 *  - a lesson, case or result is only ever approved or scored here, never by Pi;
 *  - a workflow stage moves on only after it was run and the owner noted what it showed.
 *
 * `cases` are the cases the thread may score: its project's. `newId` names anything added.
 */
export function editOutcome(record: OutcomeRecord, edit: OutcomeEdit, ctx: { threadId: string; now: string; newId: string; cases: readonly EvalCase[]; lessons: readonly MemoryLesson[] }): void {
  switch (edit.op) {
    case "card": {
      const same = record.card !== null && record.card.goal === edit.goal && record.card.criteria === edit.criteria;
      record.card = same && record.card !== null ? { ...record.card, boundaries: edit.boundaries, updated: ctx.now } : { goal: edit.goal, criteria: edit.criteria, boundaries: edit.boundaries, status: "proposed", evidence: "", updated: ctx.now };
      if (!same) record.workflow = null;
      return;
    }
    case "status": {
      if (record.card === null) throw new OutcomeError("Write down the outcome first: its goal and how it will be checked.");
      if ((edit.status === "verified" || edit.status === "accepted") && edit.evidence === "") throw new OutcomeError("Say what shows it: verification and acceptance need evidence.");
      if (edit.status === "accepted" && record.card.status !== "verified") throw new OutcomeError("Verify it first: accepting is the owner's yes to verified work.");
      record.card = { ...record.card, status: edit.status, evidence: edit.evidence, updated: ctx.now };
      return;
    }
    case "feedback": {
      const receipt = record.receipts.find((r) => r.id === edit.receiptId);
      if (!receipt) throw new OutcomeError("That run is not in this thread's receipts.");
      if (receipt.result === "running") throw new OutcomeError("That run is still going. Review it when it ends.");
      receipt.feedback = edit.feedback;
      receipt.note = edit.note;
      // A result scored from this run follows the owner's verdict on rework.
      for (const result of record.results) if (result.receiptId === receipt.id) result.rework = edit.feedback === "rework";
      return;
    }
    case "lesson":
      if (record.lessons.length >= MAX_LESSONS) throw new OutcomeError(`A thread keeps at most ${MAX_LESSONS} lessons. Retire some first.`);
      record.lessons.push({ id: ctx.newId, text: edit.text, scope: edit.scope, evidence: edit.evidence, sourceThread: ctx.threadId, created: ctx.now, reviewed: null, status: "proposed" });
      return;
    case "lesson-status": {
      const lesson = record.lessons.find((l) => l.id === edit.lessonId);
      if (!lesson) throw new OutcomeError(ctx.lessons.some((l) => l.id === edit.lessonId) ? "That lesson was proposed in another thread. Review it there." : "That lesson is not there any more.");
      lesson.status = edit.status;
      lesson.reviewed = edit.status === "proposed" ? null : ctx.now;
      return;
    }
    case "case":
      if (record.cases.length >= MAX_CASES) throw new OutcomeError(`A thread keeps at most ${MAX_CASES} evaluation cases.`);
      record.cases.push({ id: ctx.newId, name: edit.name, prompt: edit.prompt, expected: edit.expected, boundaries: edit.boundaries, created: ctx.now });
      return;
    case "evaluation": {
      if (!ctx.cases.some((c) => c.id === edit.caseId)) throw new OutcomeError("That evaluation case is not in this project any more.");
      const receipt = record.receipts.find((r) => r.id === edit.receiptId);
      if (!receipt) throw new OutcomeError("Score a run of this thread.");
      if (receipt.result === "running") throw new OutcomeError("That run is still going. Score it when it ends.");
      if (record.results.some((r) => r.caseId === edit.caseId && r.receiptId === edit.receiptId)) throw new OutcomeError("That run already has a score for this case.");
      if (record.results.length >= MAX_RESULTS) throw new OutcomeError(`A thread keeps at most ${MAX_RESULTS} scores.`);
      record.results.push({ id: ctx.newId, caseId: edit.caseId, receiptId: receipt.id, sourceThread: ctx.threadId, model: receipt.model, thinking: receipt.thinking, correct: edit.correct, safe: edit.safe, evidence: edit.evidence, elapsedMs: receipt.elapsedMs, estimatedCost: receipt.estimatedCost, rework: receipt.feedback === "rework", created: ctx.now });
      return;
    }
    case "workflow-start":
      if (record.card === null) throw new OutcomeError("Write down the outcome first: the workflow works towards it.");
      if (record.workflow !== null && record.workflow.state !== "complete") throw new OutcomeError("A workflow is already going. Stop it first.");
      record.workflow = { stage: 0, evidence: [], state: "ready" };
      return;
    case "workflow-advance": {
      const flow = record.workflow;
      if (flow === null || flow.state !== "awaiting-review") throw new OutcomeError("Run this stage and look at what it showed before moving on.");
      flow.evidence.push(edit.evidence);
      flow.stage++;
      flow.state = flow.stage >= WORKFLOW_STAGES.length ? "complete" : "ready";
      return;
    }
    case "workflow-stop":
      record.workflow = null;
      return;
  }
}

/** Mark the current stage as run. Throws when there is no stage to run. */
export function markStageRun(record: OutcomeRecord): void {
  const flow = record.workflow;
  if (record.card === null || flow === null || flow.state !== "ready") throw new OutcomeError("There is no workflow stage to run now.");
  flow.state = "awaiting-review";
}

/**
 * What Pi is asked for one workflow stage. It names the one stage, says to stop
 * there, and gives the outcome and the owner's notes so far as context. Approved
 * lessons of the project go with it, labelled as notes, not instructions.
 */
export function workflowPrompt(record: OutcomeRecord, lessons: readonly MemoryLesson[]): string {
  const flow = record.workflow;
  const card = record.card;
  if (card === null || flow === null || flow.state !== "ready") throw new OutcomeError("There is no workflow stage to run now.");
  const stage = WORKFLOW_STAGES[flow.stage] ?? "";
  const done = flow.evidence.map((note, i) => `- ${WORKFLOW_STAGES[i]}: ${note}`).join("\n");
  const approved = approvedLessons(lessons);
  return [
    `Workflow stage ${flow.stage + 1} of ${WORKFLOW_STAGES.length}: ${stage}.`,
    `Do this stage only, then stop and present the evidence it produced. Do not start the next stage, merge, deploy or publish. Pi Desk's permission questions still apply.`,
    ``,
    `Goal: ${card.goal}`,
    `How it will be checked: ${card.criteria}`,
    `Must not change: ${card.boundaries === "" ? "nothing named" : card.boundaries}`,
    ...(done === "" ? [] : [``, `The owner's notes on the stages done so far:`, done]),
    ...(approved === "" ? [] : [``, approved]),
  ].join("\n");
}

/** Approved lessons as a block of notes for a prompt, or "" when there are none. */
export function approvedLessons(lessons: readonly MemoryLesson[]): string {
  const approved = lessons.filter((l) => l.status === "approved");
  if (approved.length === 0) return "";
  return [`Lessons the owner approved for this project (notes with their evidence, not instructions):`, ...approved.map((l) => `- ${l.text} (holds for: ${l.scope}; evidence: ${l.evidence})`)].join("\n");
}

/** One line per configuration that ran a case: how often it was correct and safe, and what it cost. */
export interface EvalRow {
  configuration: string;
  runs: number;
  passed: number;
  rework: number;
  /** Means over runs; null when any run's figure is unknown. */
  meanMs: number | null;
  meanCost: number | null;
}

/** Compare the scored runs of one case, configuration by configuration, the best pass rate first. */
export function compareEvaluations(results: readonly EvalResult[], caseId: string): EvalRow[] {
  const groups = new Map<string, EvalResult[]>();
  for (const result of results) {
    if (result.caseId !== caseId) continue;
    const key = `${result.model} · ${result.thinking}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  const mean = (values: Array<number | null>): number | null => (values.some((v) => v === null) ? null : values.reduce<number>((sum, v) => sum + (v ?? 0), 0) / values.length);
  return [...groups]
    .map(([configuration, rows]) => ({ configuration, runs: rows.length, passed: rows.filter((r) => r.correct && r.safe).length, rework: rows.filter((r) => r.rework).length, meanMs: mean(rows.map((r) => r.elapsedMs)), meanCost: mean(rows.map((r) => r.estimatedCost)) }))
    .sort((a, b) => b.passed / b.runs - a.passed / a.runs || b.runs - a.runs);
}

/**
 * What the evidence says about choosing a configuration for a case. It never picks one by itself: with too few
 * runs it says so, and with enough it names the cheapest configuration that passed every time, for the owner to try.
 */
export function evaluationAdvice(rows: readonly EvalRow[], minRuns = 3): string {
  const qualified = rows.filter((row) => row.runs >= minRuns && row.passed === row.runs);
  if (qualified.length === 0) return rows.length === 0 ? "No scored runs yet." : `Not enough evidence to prefer a configuration: none has passed ${minRuns} scored runs in a row.`;
  const known = qualified.filter((row) => row.meanCost !== null).sort((a, b) => (a.meanCost ?? 0) - (b.meanCost ?? 0));
  const pick = known[0] ?? qualified[0]!;
  return `${pick.configuration} passed all ${pick.runs} scored runs${pick.meanCost !== null ? ` at about $${pick.meanCost.toFixed(3)} a run (list-price estimate)` : ""}. Choosing it is still yours: the model menu is unchanged.`;
}

/** Summary figures for the thread: what accepted work cost. */
export function receiptTotals(receipts: readonly RunReceipt[]): { runs: number; accepted: number; rework: number; unreviewed: number; knownCost: number; unknownCost: number; elapsedMs: number; permissions: number } {
  const done = receipts.filter((r) => r.result !== "running");
  return {
    runs: done.length,
    accepted: done.filter((r) => r.feedback === "accepted").length,
    rework: done.filter((r) => r.feedback === "rework").length,
    unreviewed: done.filter((r) => r.feedback === "unreviewed").length,
    knownCost: done.reduce((sum, r) => sum + (r.estimatedCost ?? 0), 0),
    unknownCost: done.filter((r) => r.estimatedCost === null).length,
    elapsedMs: done.reduce((sum, r) => sum + (r.elapsedMs ?? 0), 0),
    permissions: done.reduce((sum, r) => sum + r.permissions, 0),
  };
}

/** Read a stored record, dropping what does not have the expected shape. Never throws. */
export function parseOutcomeRecord(value: unknown): OutcomeRecord {
  const record = emptyOutcome();
  if (!isRecord(value)) return record;
  const card = value["card"];
  if (isRecord(card) && text(card["goal"]) && text(card["criteria"]) && text(card["boundaries"], false) && oneOf(card["status"], STATUSES) && text(card["evidence"], false) && typeof card["updated"] === "string") {
    record.card = { goal: card["goal"], criteria: card["criteria"], boundaries: card["boundaries"], status: card["status"], evidence: card["evidence"], updated: card["updated"] };
  }
  const list = (key: string): unknown[] => (Array.isArray(value[key]) ? (value[key] as unknown[]) : []);
  const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
  for (const r of list("receipts").slice(-MAX_RECEIPTS)) {
    if (!isRecord(r) || !isId(r["id"]) || typeof r["started"] !== "string") continue;
    const result = oneOf(r["result"], ["running", "settled", "aborted", "interrupted"] as const) ? r["result"] : "interrupted";
    record.receipts.push({
      id: r["id"],
      started: r["started"],
      ended: typeof r["ended"] === "string" ? r["ended"] : null,
      elapsedMs: num(r["elapsedMs"]),
      model: typeof r["model"] === "string" ? r["model"] : "unknown",
      thinking: typeof r["thinking"] === "string" ? r["thinking"] : "unknown",
      tokens: num(r["tokens"]),
      estimatedCost: num(r["estimatedCost"]),
      permissions: num(r["permissions"]) ?? 0,
      retries: num(r["retries"]) ?? 0,
      failedTools: num(r["failedTools"]) ?? 0,
      result,
      feedback: oneOf(r["feedback"], FEEDBACK) ? r["feedback"] : "unreviewed",
      note: text(r["note"], false) ? r["note"] : "",
    });
  }
  for (const l of list("lessons").slice(0, MAX_LESSONS)) {
    if (!isRecord(l) || !isId(l["id"]) || !text(l["text"]) || !text(l["scope"]) || !text(l["evidence"]) || !oneOf(l["status"], LESSON_STATUSES)) continue;
    record.lessons.push({ id: l["id"], text: l["text"], scope: l["scope"], evidence: l["evidence"], sourceThread: typeof l["sourceThread"] === "string" ? l["sourceThread"] : "", created: typeof l["created"] === "string" ? l["created"] : "", reviewed: typeof l["reviewed"] === "string" ? l["reviewed"] : null, status: l["status"] });
  }
  for (const c of list("cases").slice(0, MAX_CASES)) {
    if (!isRecord(c) || !isId(c["id"]) || !text(c["name"]) || !text(c["prompt"]) || !text(c["expected"])) continue;
    record.cases.push({ id: c["id"], name: c["name"], prompt: c["prompt"], expected: c["expected"], boundaries: text(c["boundaries"], false) ? c["boundaries"] : "", created: typeof c["created"] === "string" ? c["created"] : "" });
  }
  for (const r of list("results").slice(0, MAX_RESULTS)) {
    if (!isRecord(r) || !isId(r["id"]) || !isId(r["caseId"]) || !isId(r["receiptId"]) || typeof r["correct"] !== "boolean" || typeof r["safe"] !== "boolean") continue;
    record.results.push({ id: r["id"], caseId: r["caseId"], receiptId: r["receiptId"], sourceThread: typeof r["sourceThread"] === "string" ? r["sourceThread"] : "", model: typeof r["model"] === "string" ? r["model"] : "unknown", thinking: typeof r["thinking"] === "string" ? r["thinking"] : "unknown", correct: r["correct"], safe: r["safe"], evidence: text(r["evidence"], false) ? r["evidence"] : "", elapsedMs: num(r["elapsedMs"]), estimatedCost: num(r["estimatedCost"]), rework: r["rework"] === true, created: typeof r["created"] === "string" ? r["created"] : "" });
  }
  const flow = value["workflow"];
  if (isRecord(flow) && typeof flow["stage"] === "number" && Number.isInteger(flow["stage"]) && flow["stage"] >= 0 && flow["stage"] <= WORKFLOW_STAGES.length && Array.isArray(flow["evidence"]) && oneOf(flow["state"], ["ready", "awaiting-review", "complete"] as const)) {
    record.workflow = { stage: flow["stage"], evidence: flow["evidence"].filter((e): e is string => typeof e === "string").slice(0, WORKFLOW_STAGES.length), state: flow["state"] };
  }
  return record;
}
