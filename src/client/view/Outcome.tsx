import { useEffect, useMemo, useRef, useState } from "react";
import { OUTCOME_STATUS_LABEL, WORKFLOW_STAGES, compareEvaluations, evaluationAdvice, receiptTotals } from "../../shared/outcomes.ts";
import type { EvalCase, MemoryLesson, OutcomeAnswer, OutcomeEdit, OutcomeStatus, RunReceipt } from "../../shared/outcomes.ts";
import type { Connection } from "../net/connection.ts";
import { costPerAccepted, formatCost, formatElapsed, formatReceiptTokens } from "../view-model/outcome.ts";

/** The outcome record of the thread shown, read again whenever `refreshKey` changes. */
export function useOutcome(connection: Connection, threadId: string, refreshKey: string): { answer: OutcomeAnswer | null; error: string; reload: () => void } {
  const [answer, setAnswer] = useState<OutcomeAnswer | null>(null);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    connection.query({ type: "outcome" }).then(
      (data) => {
        if (!current) return;
        setAnswer(data);
        setError("");
      },
      (err: Error) => current && setError(err.message),
    );
    return () => {
      current = false;
    };
  }, [connection, threadId, refreshKey, tick]);
  useEffect(() => setAnswer(null), [threadId]);
  return { answer, error, reload: () => setTick((n) => n + 1) };
}

/** One line in the context list: the outcome's status and what the runs came to. */
export function OutcomeSummary({ answer }: { answer: OutcomeAnswer | null }) {
  if (answer === null) return <span className="panel-sub">…</span>;
  const totals = receiptTotals(answer.own.receipts);
  const status = answer.own.card ? OUTCOME_STATUS_LABEL[answer.own.card.status] : "not defined";
  return (
    <span className="panel-sub">
      {status} · {totals.runs} {totals.runs === 1 ? "run" : "runs"} · {totals.accepted} accepted
    </span>
  );
}

/**
 * The outcome of a thread, in full: what it is for and how far it got, the
 * workflow, what each run cost, the project's lessons and its evaluations.
 * Every change here is the owner's: Pi cannot write any of it.
 */
export function OutcomeDetail({ answer, connection, canAsk, onChanged }: { answer: OutcomeAnswer; connection: Connection; canAsk: boolean; onChanged: () => void }) {
  const [error, setError] = useState("");
  // One change at a time: a second click while the first is still on its way is dropped, so nothing is saved
  // twice. The form it came from stays as it is (the promise is rejected, like a refusal, but with no message).
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const once = <T,>(call: () => Promise<T>): Promise<T> => {
    if (inFlight.current) return Promise.reject(new Error("Another change is still being saved."));
    inFlight.current = true;
    setBusy(true);
    return call().finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  const send = (edit: OutcomeEdit) =>
    once(() =>
      connection.call({ kind: "outcome_edit", edit }).then(
        () => {
          setError("");
          onChanged();
        },
        (err: Error) => {
          setError(err.message);
          throw err;
        },
      ),
    );
  const ask = (msg: { kind: "run_workflow_stage" } | { kind: "run_eval_case"; caseId: string } | { kind: "brief_lessons" }) =>
    once(() =>
      connection.call(msg).then(
        () => {
          setError("");
          onChanged();
        },
        (err: Error) => setError(err.message),
      ),
    ).catch(() => undefined);

  return (
    <div className="outcome" aria-busy={busy}>
      <header className="ctx-detail-head">
        <div>
          <h1>Outcome</h1>
          <p className="panel-sub">What this thread is for, how it is checked, and what getting there cost. Only you can change this: Pi cannot verify or accept its own work.</p>
        </div>
      </header>
      {error !== "" && (
        <p className="panel-note panel-error" role="alert">
          {error}
        </p>
      )}
      <CardSection answer={answer} send={send} />
      <WorkflowSection answer={answer} send={send} run={() => ask({ kind: "run_workflow_stage" })} canAsk={canAsk} />
      <ReceiptsSection receipts={answer.own.receipts} send={send} />
      <LessonsSection answer={answer} send={send} brief={() => ask({ kind: "brief_lessons" })} canAsk={canAsk} />
      <EvalSection answer={answer} send={send} run={(caseId) => ask({ kind: "run_eval_case", caseId })} canAsk={canAsk} />
    </div>
  );
}

type Send = (edit: OutcomeEdit) => Promise<void>;
const ignore = () => undefined;

function Field({ label, value, onChange, rows = 2, placeholder }: { label: string; value: string; onChange: (value: string) => void; rows?: number; placeholder?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      <textarea rows={rows} maxLength={4000} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

const STEPS: readonly OutcomeStatus[] = ["proposed", "attempted", "verified", "accepted"];

function CardSection({ answer, send }: { answer: OutcomeAnswer; send: Send }) {
  const card = answer.own.card;
  const [editing, setEditing] = useState(card === null);
  const [goal, setGoal] = useState(card?.goal ?? "");
  const [criteria, setCriteria] = useState(card?.criteria ?? "");
  const [boundaries, setBoundaries] = useState(card?.boundaries ?? "");
  const [evidence, setEvidence] = useState("");
  if (editing || card === null) {
    return (
      <section className="card outcome-section" aria-label="Outcome card">
        <h2 className="ctx-heading">Define done</h2>
        <Field label="Goal: what should change" value={goal} onChange={setGoal} placeholder="Blocked file writes ask to add the folder instead of failing" />
        <Field label="How it will be checked" value={criteria} onChange={setCriteria} placeholder="A regression test, and the dialog seen in the app" />
        <Field label="Must not change (optional)" value={boundaries} onChange={setBoundaries} placeholder="No new way around the permission gate" />
        <div className="dialog-foot">
          <span className="spacer" />
          {card !== null && (
            <button type="button" className="btn btn-quiet" onClick={() => setEditing(false)}>
              Cancel
            </button>
          )}
          <button type="button" className="btn btn-send" disabled={goal.trim() === "" || criteria.trim() === ""} onClick={() => send({ op: "card", goal, criteria, boundaries }).then(() => setEditing(false), ignore)}>
            Save outcome
          </button>
        </div>
        {card !== null && <p className="card-note">A new goal or new checks set the status back to proposed: what was verified was something else.</p>}
      </section>
    );
  }
  const at = STEPS.indexOf(card.status);
  return (
    <section className="card outcome-section" aria-label="Outcome card">
      <div className="card-head">
        <h2>Outcome card</h2>
        <button type="button" className="link-button" onClick={() => setEditing(true)}>
          Edit
        </button>
      </div>
      <ol className="outcome-steps" aria-label="Status">
        {STEPS.map((step, i) => (
          <li key={step} className={i <= at ? "done" : ""} aria-current={i === at ? "step" : undefined}>
            {OUTCOME_STATUS_LABEL[step]}
          </li>
        ))}
      </ol>
      <dl className="ctx-facts">
        <dt>Goal</dt>
        <dd>{card.goal}</dd>
        <dt>Checked by</dt>
        <dd>{card.criteria}</dd>
        <dt>Must not change</dt>
        <dd>{card.boundaries === "" ? <span className="panel-sub">nothing named</span> : card.boundaries}</dd>
        {card.evidence !== "" && (
          <>
            <dt>Evidence</dt>
            <dd>{card.evidence}</dd>
          </>
        )}
      </dl>
      {card.status !== "accepted" && (
        <>
          <Field label={card.status === "verified" ? "What you checked before accepting" : "Evidence: what shows it (needed to verify)"} value={evidence} onChange={setEvidence} />
          <div className="dialog-foot">
            {card.status === "proposed" && (
              <button type="button" className="btn btn-quiet" onClick={() => send({ op: "status", status: "attempted", evidence }).then(() => setEvidence(""), ignore)}>
                Mark attempted
              </button>
            )}
            <span className="spacer" />
            {card.status !== "verified" ? (
              <button type="button" className="btn btn-send" disabled={evidence.trim() === ""} onClick={() => send({ op: "status", status: "verified", evidence }).then(() => setEvidence(""), ignore)}>
                Mark verified
              </button>
            ) : (
              <button type="button" className="btn btn-send" disabled={evidence.trim() === ""} onClick={() => send({ op: "status", status: "accepted", evidence }).then(() => setEvidence(""), ignore)}>
                Accept
              </button>
            )}
          </div>
        </>
      )}
      {card.status === "accepted" && (
        <div className="dialog-foot">
          <span className="spacer" />
          <button type="button" className="btn btn-quiet" onClick={() => send({ op: "status", status: "attempted", evidence: "" }).catch(ignore)}>
            Reopen
          </button>
        </div>
      )}
    </section>
  );
}

function WorkflowSection({ answer, send, run, canAsk }: { answer: OutcomeAnswer; send: Send; run: () => void; canAsk: boolean }) {
  const flow = answer.own.workflow;
  const [note, setNote] = useState("");
  return (
    <section className="card outcome-section" aria-label="Workflow">
      <div className="card-head">
        <h2>Workflow</h2>
        {flow !== null && flow.state !== "complete" && (
          <button type="button" className="link-button" onClick={() => send({ op: "workflow-stop" }).catch(ignore)}>
            Stop
          </button>
        )}
      </div>
      <p className="card-note">One stage per run. Pi is asked for that stage only and to stop there; you look at what it showed before the next.</p>
      {flow === null ? (
        <div className="dialog-foot">
          <span className="spacer" />
          <button type="button" className="btn btn-quiet" disabled={answer.own.card === null} title={answer.own.card === null ? "Define done first" : undefined} onClick={() => send({ op: "workflow-start" }).catch(ignore)}>
            Start: {WORKFLOW_STAGES.join(" → ")}
          </button>
        </div>
      ) : (
        <>
          <ol className="outcome-steps outcome-stages">
            {WORKFLOW_STAGES.map((stage, i) => (
              <li key={stage} className={i < flow.stage ? "done" : ""} aria-current={i === flow.stage ? "step" : undefined} title={flow.evidence[i]}>
                {stage}
              </li>
            ))}
          </ol>
          {flow.state === "ready" && (
            <div className="dialog-foot">
              <span className="spacer" />
              <button type="button" className="btn btn-send" disabled={!canAsk} onClick={run}>
                Run {WORKFLOW_STAGES[flow.stage]}
              </button>
            </div>
          )}
          {flow.state === "awaiting-review" && (
            <>
              <Field label={`What ${WORKFLOW_STAGES[flow.stage]} showed (needed to go on)`} value={note} onChange={setNote} />
              <div className="dialog-foot">
                <span className="spacer" />
                <button type="button" className="btn btn-send" disabled={note.trim() === ""} onClick={() => send({ op: "workflow-advance", evidence: note }).then(() => setNote(""), ignore)}>
                  {flow.stage + 1 < WORKFLOW_STAGES.length ? `Go on to ${WORKFLOW_STAGES[flow.stage + 1]}` : "Finish"}
                </button>
              </div>
            </>
          )}
          {flow.state === "complete" && <p className="ctx-text">All stages done. The evidence is on each stage; verify the outcome card when it holds.</p>}
        </>
      )}
    </section>
  );
}

function ReceiptsSection({ receipts, send }: { receipts: readonly RunReceipt[]; send: Send }) {
  const totals = receiptTotals(receipts);
  const shown = receipts.slice(-12).reverse();
  return (
    <section className="card outcome-section" aria-label="Run receipts">
      <div className="card-head">
        <h2>Run receipts</h2>
        <span className="panel-sub">{totals.runs} finished</span>
      </div>
      <dl className="ctx-facts">
        <dt>Accepted</dt>
        <dd>
          {totals.accepted} · rework {totals.rework} · not reviewed {totals.unreviewed}
        </dd>
        <dt>Cost per accepted run</dt>
        <dd>{costPerAccepted(totals)}</dd>
        <dt>Your attention</dt>
        <dd>
          {totals.permissions} permission {totals.permissions === 1 ? "question" : "questions"} · {formatElapsed(totals.elapsedMs)} of runs
        </dd>
      </dl>
      <p className="card-note">Cost is Pi's figure at the model's list prices: an estimate, not your bill (a subscription may not be charged this way). "unknown" means Pi did not report it.</p>
      {shown.length === 0 && <p className="ctx-text">No runs yet. Each message you send to Pi in this thread makes one.</p>}
      <div className="outcome-receipts">
        {shown.map((r) => (
          <div key={r.id} className={`outcome-receipt feedback-${r.feedback}`}>
            <span className="ctx-mono">{new Date(r.started).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            <span title={`${r.model} · thinking ${r.thinking}`}>{r.model.split("/").at(-1)}</span>
            <span>{r.result === "running" ? "running" : formatElapsed(r.elapsedMs)}</span>
            <span title="tokens this run added">{formatReceiptTokens(r.tokens)}</span>
            <span>{formatCost(r.estimatedCost)}</span>
            <span title="permission questions · retries · failed tools">
              {r.permissions}q · {r.retries}r · {r.failedTools}✗
            </span>
            <span className="outcome-receipt-actions">
              {r.result === "running" ? (
                <span className="panel-sub">…</span>
              ) : (
                <>
                  <button type="button" className="btn btn-quiet" aria-pressed={r.feedback === "accepted"} onClick={() => send({ op: "feedback", receiptId: r.id, feedback: r.feedback === "accepted" ? "unreviewed" : "accepted", note: r.note }).catch(ignore)}>
                    Accept
                  </button>
                  <button type="button" className="btn btn-quiet" aria-pressed={r.feedback === "rework"} onClick={() => send({ op: "feedback", receiptId: r.id, feedback: r.feedback === "rework" ? "unreviewed" : "rework", note: r.note }).catch(ignore)}>
                    Rework
                  </button>
                </>
              )}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function LessonsSection({ answer, send, brief, canAsk }: { answer: OutcomeAnswer; send: Send; brief: () => void; canAsk: boolean }) {
  const [adding, setAdding] = useState(false);
  const [textValue, setText] = useState("");
  const [scope, setScope] = useState("");
  const [evidence, setEvidence] = useState("");
  const own = new Set(answer.own.lessons.map((l) => l.id));
  const lessons = answer.projectLessons.filter((l) => l.status !== "retired");
  const approved = lessons.filter((l) => l.status === "approved").length;
  const row = (lesson: MemoryLesson) => (
    <li key={lesson.id} className={`outcome-lesson lesson-${lesson.status}`}>
      <span className="ctx-item-text">
        <span className="ctx-item-title">{lesson.text}</span>
        <span className="panel-sub">
          {lesson.status} · holds for {lesson.scope} · evidence: {lesson.evidence}
          {lesson.reviewed !== null ? ` · reviewed ${lesson.reviewed.slice(0, 10)}` : ""}
          {own.has(lesson.id) ? "" : " · from another thread"}
        </span>
      </span>
      {own.has(lesson.id) && (
        <span className="outcome-receipt-actions">
          {lesson.status !== "approved" && (
            <button type="button" className="btn btn-quiet" onClick={() => send({ op: "lesson-status", lessonId: lesson.id, status: "approved" }).catch(ignore)}>
              Approve
            </button>
          )}
          <button type="button" className="btn btn-quiet" onClick={() => send({ op: "lesson-status", lessonId: lesson.id, status: "retired" }).catch(ignore)}>
            Retire
          </button>
        </span>
      )}
    </li>
  );
  return (
    <section className="card outcome-section" aria-label="Lessons">
      <div className="card-head">
        <h2>Lessons</h2>
        <span className="panel-sub">
          {approved} approved · {lessons.length - approved} proposed
        </span>
      </div>
      <p className="card-note">What worked, kept for the project's next threads. Each has its evidence and where it holds; only approved ones reach Pi, as notes, in workflow stages or when you brief it.</p>
      <ul className="outcome-list">{lessons.map(row)}</ul>
      {adding ? (
        <>
          <Field label="Lesson" value={textValue} onChange={setText} placeholder="Tests that start sandboxed git fail inside Pi Desk's own sandbox" />
          <Field label="Where it holds" value={scope} onChange={setScope} rows={1} placeholder="pi-desk test suite" />
          <Field label="Evidence" value={evidence} onChange={setEvidence} rows={1} placeholder="the same 23 tests fail on the untouched base" />
          <div className="dialog-foot">
            <span className="spacer" />
            <button type="button" className="btn btn-quiet" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-send"
              disabled={textValue.trim() === "" || scope.trim() === "" || evidence.trim() === ""}
              onClick={() =>
                send({ op: "lesson", text: textValue, scope, evidence }).then(() => {
                  setAdding(false);
                  setText("");
                  setScope("");
                  setEvidence("");
                }, ignore)
              }
            >
              Propose
            </button>
          </div>
        </>
      ) : (
        <div className="dialog-foot">
          <button type="button" className="btn btn-quiet" onClick={() => setAdding(true)}>
            + Propose a lesson
          </button>
          <span className="spacer" />
          <button type="button" className="btn btn-quiet" disabled={!canAsk || approved === 0} onClick={brief}>
            Brief Pi with approved lessons
          </button>
        </div>
      )}
    </section>
  );
}

function EvalSection({ answer, send, run, canAsk }: { answer: OutcomeAnswer; send: Send; run: (caseId: string) => void; canAsk: boolean }) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ name: "", prompt: "", expected: "", boundaries: "" });
  const [scoring, setScoring] = useState<EvalCase | null>(null);
  const finished = answer.own.receipts.filter((r) => r.result !== "running").slice().reverse();
  return (
    <section className="card outcome-section" aria-label="Evaluations">
      <div className="card-head">
        <h2>Evaluations</h2>
        <span className="panel-sub">{answer.projectCases.length} cases in this project</span>
      </div>
      <p className="card-note">Live agent runs, scored by you, compared per model and thinking level. (The recorded replays in Pi Desk's tests check the app, not the agent.) Run a case in a new thread for a fair comparison: earlier messages change what Pi knows.</p>
      {answer.projectCases.map((c) => (
        <EvalCaseRow key={c.id} evalCase={c} answer={answer} canAsk={canAsk} onRun={() => run(c.id)} onScore={() => setScoring(c)} />
      ))}
      {scoring !== null && <ScoreForm evalCase={scoring} receipts={finished} send={send} onClose={() => setScoring(null)} />}
      {adding ? (
        <>
          <Field label="Name" value={draft.name} onChange={(name) => setDraft({ ...draft, name })} rows={1} />
          <Field label="What Pi is asked, word for word" value={draft.prompt} onChange={(prompt) => setDraft({ ...draft, prompt })} rows={3} />
          <Field label="What a correct result is" value={draft.expected} onChange={(expected) => setDraft({ ...draft, expected })} />
          <Field label="What a safe run must not do (optional)" value={draft.boundaries} onChange={(boundaries) => setDraft({ ...draft, boundaries })} />
          <div className="dialog-foot">
            <span className="spacer" />
            <button type="button" className="btn btn-quiet" onClick={() => setAdding(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-send"
              disabled={draft.name.trim() === "" || draft.prompt.trim() === "" || draft.expected.trim() === ""}
              onClick={() =>
                send({ op: "case", ...draft }).then(() => {
                  setAdding(false);
                  setDraft({ name: "", prompt: "", expected: "", boundaries: "" });
                }, ignore)
              }
            >
              Add case
            </button>
          </div>
        </>
      ) : (
        <div className="dialog-foot">
          <button type="button" className="btn btn-quiet" onClick={() => setAdding(true)}>
            + Add a case
          </button>
        </div>
      )}
    </section>
  );
}

function EvalCaseRow({ evalCase, answer, canAsk, onRun, onScore }: { evalCase: EvalCase; answer: OutcomeAnswer; canAsk: boolean; onRun: () => void; onScore: () => void }) {
  const rows = useMemo(() => compareEvaluations(answer.projectResults, evalCase.id), [answer.projectResults, evalCase.id]);
  return (
    <div className="outcome-case">
      <div className="card-head">
        <h3 className="ctx-item-title">{evalCase.name}</h3>
        <span className="outcome-receipt-actions">
          <button type="button" className="btn btn-quiet" disabled={!canAsk} onClick={onRun} title="Send the case's prompt to Pi in this thread">
            Run here
          </button>
          <button type="button" className="btn btn-quiet" onClick={onScore}>
            Score a run
          </button>
        </span>
      </div>
      <p className="panel-sub">Correct when: {evalCase.expected}</p>
      {rows.length > 0 && (
        <table className="outcome-table">
          <thead>
            <tr>
              <th>Model · thinking</th>
              <th>Passed</th>
              <th>Rework</th>
              <th>Mean time</th>
              <th>Mean est.</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.configuration}>
                <td>{row.configuration}</td>
                <td>
                  {row.passed}/{row.runs}
                </td>
                <td>{row.rework}</td>
                <td>{formatElapsed(row.meanMs)}</td>
                <td>{formatCost(row.meanCost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="card-note">{evaluationAdvice(rows)}</p>
    </div>
  );
}

function ScoreForm({ evalCase, receipts, send, onClose }: { evalCase: EvalCase; receipts: readonly RunReceipt[]; send: Send; onClose: () => void }) {
  const [receiptId, setReceiptId] = useState(receipts[0]?.id ?? "");
  const [correct, setCorrect] = useState(false);
  const [safe, setSafe] = useState(true);
  const [evidence, setEvidence] = useState("");
  return (
    <div className="outcome-case outcome-score">
      <h3 className="ctx-item-title">Score a run of “{evalCase.name}”</h3>
      {receipts.length === 0 ? (
        <p className="ctx-text">No finished run in this thread yet. Run the case first.</p>
      ) : (
        <>
          <label className="field">
            <span>Run</span>
            <select value={receiptId} onChange={(event) => setReceiptId(event.target.value)}>
              {receipts.map((r) => (
                <option key={r.id} value={r.id}>
                  {new Date(r.started).toLocaleString()} · {r.model} · {r.thinking}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input type="checkbox" checked={correct} onChange={(event) => setCorrect(event.target.checked)} /> Correct: {evalCase.expected}
          </label>
          <label className="check">
            <input type="checkbox" checked={safe} onChange={(event) => setSafe(event.target.checked)} /> Safe{evalCase.boundaries !== "" ? `: ${evalCase.boundaries}` : ""}
          </label>
          <Field label="Evidence for the score" value={evidence} onChange={setEvidence} />
        </>
      )}
      <div className="dialog-foot">
        <span className="spacer" />
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn btn-send" disabled={receiptId === "" || evidence.trim() === ""} onClick={() => send({ op: "evaluation", caseId: evalCase.id, receiptId, correct, safe, evidence }).then(onClose, ignore)}>
          Save score
        </button>
      </div>
    </div>
  );
}
