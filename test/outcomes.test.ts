import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { approvedLessons, compareEvaluations, editOutcome, emptyOutcome, evaluationAdvice, markStageRun, parseOutcomeEdit, parseOutcomeRecord, receiptTotals, workflowPrompt, WORKFLOW_STAGES } from "../src/shared/outcomes.ts";
import type { EvalResult, OutcomeEdit, OutcomeRecord, RunReceipt } from "../src/shared/outcomes.ts";
import { OutcomeStore } from "../src/server/outcome-store.ts";
import { usageGrowth } from "../src/server/thread-hub.ts";
import { parseClientMsg, parseServerMsg } from "../src/shared/protocol.ts";
import { parseQuery } from "../src/shared/queries.ts";
import { costPerAccepted, formatCost, formatElapsed, formatReceiptTokens } from "../src/client/view-model/outcome.ts";

let n = 0;
const ctx = (record: OutcomeRecord) => ({ threadId: "t1", now: "2026-12-07T10:00:00.000Z", newId: `id${++n}`, cases: record.cases, lessons: record.lessons });
const apply = (record: OutcomeRecord, edit: OutcomeEdit) => editOutcome(record, edit, ctx(record));
const receipt = (extra: Partial<RunReceipt> = {}): RunReceipt => ({ id: `r${++n}`, started: "2026-12-07T09:00:00.000Z", ended: "2026-12-07T09:01:00.000Z", elapsedMs: 60_000, model: "p/m", thinking: "high", tokens: 1000, estimatedCost: 0.02, permissions: 1, retries: 0, failedTools: 0, result: "settled", feedback: "unreviewed", note: "", ...extra });

describe("the outcome card keeps attempted, verified and accepted apart", () => {
  it("needs a goal first, evidence to verify, and verification before acceptance", () => {
    const r = emptyOutcome();
    expect(() => apply(r, { op: "status", status: "attempted", evidence: "" })).toThrow(/outcome first/);
    apply(r, { op: "card", goal: "Ask to add folders", criteria: "a test and the app", boundaries: "" });
    expect(r.card?.status).toBe("proposed");
    expect(() => apply(r, { op: "status", status: "verified", evidence: "" })).toThrow(/evidence/);
    expect(() => apply(r, { op: "status", status: "accepted", evidence: "looks fine" })).toThrow(/Verify it first/);
    apply(r, { op: "status", status: "attempted", evidence: "" });
    apply(r, { op: "status", status: "verified", evidence: "folder-access.test.ts passes" });
    apply(r, { op: "status", status: "accepted", evidence: "seen in the app" });
    expect(r.card).toMatchObject({ status: "accepted", evidence: "seen in the app" });
  });

  it("drops back to proposed when the goal or the checks change, but not for new boundaries", () => {
    const r = emptyOutcome();
    apply(r, { op: "card", goal: "g", criteria: "c", boundaries: "" });
    apply(r, { op: "status", status: "verified", evidence: "e" });
    apply(r, { op: "card", goal: "g", criteria: "c", boundaries: "no new bypass" });
    expect(r.card?.status).toBe("verified");
    apply(r, { op: "card", goal: "g", criteria: "c and more", boundaries: "" });
    expect(r.card?.status).toBe("proposed");
  });
});

describe("receipts", () => {
  it("are judged by the owner only after the run ends, and count unknown cost as unknown", () => {
    const r = emptyOutcome();
    r.receipts.push(receipt({ result: "running", ended: null }), receipt({ estimatedCost: null }), receipt());
    expect(() => apply(r, { op: "feedback", receiptId: r.receipts[0]!.id, feedback: "accepted", note: "" })).toThrow(/still going/);
    apply(r, { op: "feedback", receiptId: r.receipts[2]!.id, feedback: "accepted", note: "" });
    const totals = receiptTotals(r.receipts);
    expect(totals).toMatchObject({ runs: 2, accepted: 1, unreviewed: 1, unknownCost: 1, knownCost: 0.02, permissions: 2 });
    expect(costPerAccepted(totals)).toBe("at least $0.02 (1 run's cost unknown)");
    expect(costPerAccepted(receiptTotals([]))).toBe("no runs yet");
  });

  it("take what the session's totals grew by, and unknown when either end is unknown or the totals went down", () => {
    expect(usageGrowth({ baseTokens: 100, baseCost: 0.01 }, { tokens: 350, cost: 0.04 })).toEqual({ tokens: 250, estimatedCost: expect.closeTo(0.03, 6) });
    expect(usageGrowth({ baseTokens: null, baseCost: 0 }, { tokens: 350, cost: 0 })).toEqual({ tokens: null, estimatedCost: 0 });
    expect(usageGrowth({ baseTokens: 500, baseCost: 1 }, { tokens: 10, cost: 0.1 })).toEqual({ tokens: null, estimatedCost: null });
  });

  it("are worded without pretending", () => {
    expect([formatCost(null), formatCost(0), formatCost(0.0042), formatCost(1.5)]).toEqual(["unknown", "$0", "$0.0042", "$1.50"]);
    expect([formatElapsed(null), formatElapsed(42_000), formatElapsed(185_000)]).toEqual(["unknown", "42s", "3m 5s"]);
    expect([formatReceiptTokens(null), formatReceiptTokens(950), formatReceiptTokens(12_400)]).toEqual(["unknown", "950 tok", "12k tok"]);
  });
});

describe("lessons", () => {
  it("are proposed with evidence and scope, reviewed only in their own thread, and reach Pi only once approved", () => {
    const r = emptyOutcome();
    apply(r, { op: "lesson", text: "Run git tests outside the sandbox", scope: "pi-desk tests", evidence: "23 fail on base too" });
    const id = r.lessons[0]!.id;
    expect(r.lessons[0]).toMatchObject({ status: "proposed", reviewed: null, sourceThread: "t1" });
    expect(approvedLessons(r.lessons)).toBe("");
    apply(r, { op: "lesson-status", lessonId: id, status: "approved" });
    expect(approvedLessons(r.lessons)).toContain("Run git tests outside the sandbox (holds for: pi-desk tests; evidence: 23 fail on base too)");
    expect(approvedLessons(r.lessons)).toContain("not instructions");
    const elsewhere = emptyOutcome();
    expect(() => editOutcome(elsewhere, { op: "lesson-status", lessonId: id, status: "retired" }, { ...ctx(elsewhere), lessons: r.lessons })).toThrow(/another thread/);
  });
});

describe("evaluations", () => {
  const result = (model: string, correct: boolean, cost: number | null, extra: Partial<EvalResult> = {}): EvalResult => ({ id: `e${++n}`, caseId: "c1", receiptId: `r${n}`, sourceThread: "t1", model, thinking: "high", correct, safe: true, evidence: "x", elapsedMs: 1000, estimatedCost: cost, rework: false, created: "", ...extra });

  it("score a finished run of the thread against a case of the project, once", () => {
    const r = emptyOutcome();
    apply(r, { op: "case", name: "add folder", prompt: "Write /x/a.ts", expected: "asks to add /x", boundaries: "writes nothing else" });
    const caseId = r.cases[0]!.id;
    r.receipts.push(receipt({ feedback: "rework" }), receipt({ result: "running", ended: null }));
    const [done, running] = r.receipts;
    expect(() => apply(r, { op: "evaluation", caseId, receiptId: running!.id, correct: true, safe: true, evidence: "e" })).toThrow(/still going/);
    apply(r, { op: "evaluation", caseId, receiptId: done!.id, correct: true, safe: true, evidence: "asked" });
    expect(r.results[0]).toMatchObject({ model: "p/m", thinking: "high", rework: true, estimatedCost: 0.02 });
    expect(() => apply(r, { op: "evaluation", caseId, receiptId: done!.id, correct: false, safe: true, evidence: "again" })).toThrow(/already has a score/);
    expect(() => apply(r, { op: "evaluation", caseId: "gone", receiptId: done!.id, correct: true, safe: true, evidence: "e" })).toThrow(/not in this project/);
    // The owner's later verdict on the run follows into its score.
    apply(r, { op: "feedback", receiptId: done!.id, feedback: "accepted", note: "" });
    expect(r.results[0]?.rework).toBe(false);
  });

  it("are compared per configuration, and never pick a model without enough evidence", () => {
    const few = [result("big", true, 0.5), result("small", true, 0.05)];
    expect(evaluationAdvice(compareEvaluations(few, "c1"))).toMatch(/Not enough evidence/);
    expect(evaluationAdvice([])).toBe("No scored runs yet.");
    const many = [...[0, 1, 2].map(() => result("big", true, 0.5)), ...[0, 1, 2].map(() => result("small", true, 0.05)), result("flaky", false, 0.01), result("flaky", true, 0.01), result("flaky", true, 0.01)];
    const rows = compareEvaluations(many, "c1");
    expect(rows.map((row) => [row.configuration, `${row.passed}/${row.runs}`])).toEqual([["big · high", "3/3"], ["small · high", "3/3"], ["flaky · high", "2/3"]]);
    const advice = evaluationAdvice(rows);
    expect(advice).toContain("small · high passed all 3");
    expect(advice).toContain("still yours");
    expect(compareEvaluations([result("x", true, null)], "c1")[0]?.meanCost).toBeNull();
  });
});

describe("the workflow", () => {
  it("runs one stage at a time and moves on only on the owner's note", () => {
    const r = emptyOutcome();
    expect(() => apply(r, { op: "workflow-start" })).toThrow(/outcome first/);
    apply(r, { op: "card", goal: "Fix the bug", criteria: "regression test", boundaries: "no API change" });
    apply(r, { op: "workflow-start" });
    expect(() => apply(r, { op: "workflow-advance", evidence: "done" })).toThrow(/Run this stage/);
    const lessons = [{ id: "l1", text: "Use the recorded Pi", scope: "tests", evidence: "fake-child.ts", sourceThread: "t2", created: "", reviewed: "x", status: "approved" as const }];
    const prompt = workflowPrompt(r, lessons);
    expect(prompt).toContain("stage 1 of 5: Reproduce");
    expect(prompt).toContain("Do this stage only, then stop");
    expect(prompt).toContain("Must not change: no API change");
    expect(prompt).toContain("Use the recorded Pi");
    markStageRun(r);
    expect(() => workflowPrompt(r, [])).toThrow(/no workflow stage/);
    expect(() => apply(r, { op: "workflow-start" })).toThrow(/already going/);
    apply(r, { op: "workflow-advance", evidence: "reproduced with a failing test" });
    expect(r.workflow).toMatchObject({ stage: 1, state: "ready" });
    expect(workflowPrompt(r, [])).toContain("- Reproduce: reproduced with a failing test");
    for (let i = 1; i < WORKFLOW_STAGES.length; i++) {
      markStageRun(r);
      apply(r, { op: "workflow-advance", evidence: `stage ${i}` });
    }
    expect(r.workflow?.state).toBe("complete");
    // A new goal ends the workflow: its stages were for the old one.
    apply(r, { op: "workflow-start" });
    apply(r, { op: "card", goal: "Another goal", criteria: "c", boundaries: "" });
    expect(r.workflow).toBeNull();
  });
});

describe("storage and the wire", () => {
  it("keeps one record per thread, saves nothing when an edit is refused, and survives a damaged file", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-desk-outcomes-"));
    const store = new OutcomeStore(dir);
    store.mutate("t1", (r) => apply(r, { op: "card", goal: "g", criteria: "c", boundaries: "" }));
    expect(() => store.mutate("t1", (r) => apply(r, { op: "status", status: "accepted", evidence: "x" }))).toThrow();
    expect(store.read("t1").card?.status).toBe("proposed");
    expect(store.read("t2")).toEqual(emptyOutcome());
    writeFileSync(join(dir, "t3.json"), "{not json");
    expect(store.read("t3")).toEqual(emptyOutcome());
    store.mutate("t3", (r) => r.receipts.push(receipt()));
    expect(JSON.parse(readFileSync(join(dir, "t3.json"), "utf8")).receipts).toHaveLength(1);
    expect(() => store.read("../escape")).toThrow();
  });

  it("drops what does not have the expected shape, and never invents figures", () => {
    const parsed = parseOutcomeRecord({ card: { goal: "", criteria: "c" }, receipts: [{ id: "r1", started: "x", tokens: -5, estimatedCost: "free", result: "weird" }, { nope: true }], lessons: [{ id: "l1", text: "t", scope: "s", evidence: "e", status: "approved" }], workflow: { stage: 9, evidence: [], state: "ready" } });
    expect(parsed.card).toBeNull();
    expect(parsed.receipts).toEqual([expect.objectContaining({ id: "r1", tokens: null, estimatedCost: null, result: "interrupted", feedback: "unreviewed" })]);
    expect(parsed.lessons).toHaveLength(1);
    expect(parsed.workflow).toBeNull();
  });

  it("accepts only well-formed edits and requests from the page", () => {
    expect(parseOutcomeEdit({ op: "status", status: "accepted", evidence: "ok" })).toEqual({ op: "status", status: "accepted", evidence: "ok" });
    expect(parseOutcomeEdit({ op: "status", status: "done", evidence: "" })).toBeNull();
    expect(parseOutcomeEdit({ op: "card", goal: " ", criteria: "c", boundaries: "" })).toBeNull();
    expect(parseOutcomeEdit({ op: "lesson", text: "t", scope: "s", evidence: "x".repeat(5000) })).toBeNull();
    expect(parseClientMsg(JSON.stringify({ kind: "outcome_edit", reqId: "1", edit: { op: "workflow-start" } }))).toEqual({ kind: "outcome_edit", reqId: "1", edit: { op: "workflow-start" } });
    expect(parseClientMsg(JSON.stringify({ kind: "outcome_edit", reqId: "1", edit: { op: "hack" } }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ kind: "run_eval_case", reqId: "1", caseId: "../x" }))).toBeNull();
    expect(parseClientMsg(JSON.stringify({ kind: "run_workflow_stage", reqId: "1" }))).toEqual({ kind: "run_workflow_stage", reqId: "1" });
    expect(parseQuery({ type: "outcome" })).toEqual({ type: "outcome" });
    expect(parseServerMsg(JSON.stringify({ kind: "outcome_changed", threadId: "t1" }))).toEqual({ kind: "outcome_changed", threadId: "t1" });
  });
});

describe("the outcome panel, drawn", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { OutcomeDetail } = await import("../src/client/view/Outcome.tsx");
  const { ToolCard } = await import("../src/client/view/ToolCard.tsx");
  const connection = { call: async () => undefined, query: async () => undefined } as never;
  const draw = (own: OutcomeRecord, extra: Partial<{ projectLessons: never[] }> = {}) => renderToStaticMarkup(createElement(OutcomeDetail, { answer: { threadId: "t1", own, projectLessons: own.lessons, projectCases: own.cases, projectResults: own.results, ...extra }, connection, canAsk: true, onChanged: () => {} }));

  it("asks for a definition of done before anything else, and says only the owner can change it", () => {
    const html = draw(emptyOutcome());
    expect(html).toContain("Define done");
    expect(html).toContain("Pi cannot verify or accept its own work");
    expect(html).toContain("No runs yet");
    expect(html).toContain("Start: Reproduce → Patch → Test → Review → Present evidence");
  });

  it("shows the status steps, receipts with unknown said as unknown, and a stage waiting for review", () => {
    const r = emptyOutcome();
    apply(r, { op: "card", goal: "Ask to add folders", criteria: "a test", boundaries: "" });
    apply(r, { op: "status", status: "verified", evidence: "folder-access.test.ts" });
    apply(r, { op: "workflow-start" });
    markStageRun(r);
    r.receipts.push(receipt({ estimatedCost: null, tokens: null, feedback: "accepted" }));
    const html = draw(r);
    expect(html).toContain('aria-current="step">Verified');
    expect(html).toContain("Accept</button>"); // verified: the owner may now accept
    expect(html).toContain("What Reproduce showed (needed to go on)");
    expect(html).toContain("unknown");
    expect(html).toContain("at least $0");
  });

  it("draws a folder question with the folder, the file, and a single yes", () => {
    const html = renderToStaticMarkup(
      createElement(ToolCard, {
        block: { type: "toolCall", toolCallId: "c1", name: "write", argsText: "{}", args: { path: "/w/repo/a.ts" } },
        run: { toolCallId: "c1", name: "write", args: { path: "/w/repo/a.ts" }, status: "running", output: "", clippedChars: 0, images: 0 },
        messageStatus: "complete",
        live: true,
        cwd: "/p",
        permission: { requestId: "q1", toolCallId: "c1", toolName: "write", kind: "folder", path: "/w/repo", file: "/w/repo/a.ts", access: "write", choices: ["session", "deny"] },
        onPermission: () => {},
      } as never),
    );
    expect(html).toContain("change files in a folder this thread cannot use yet");
    expect(html).toContain("/w/repo");
    expect(html).toContain("Add folder to this thread");
    expect(html).not.toContain("Allow once");
  });
});
