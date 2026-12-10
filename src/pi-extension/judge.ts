/**
 * "Auto" mode's question: does this command fit what the user asked for?
 *
 * Pi Desk has no model of its own. The question goes to a decision model
 * through Pi (`ctx.modelRegistry.classify`), which finds the model, its
 * credentials and its price; this file only words the question and reads the
 * answer. Decision models do not chat: they answer a typed yes or no about
 * some JSON, with a probability.
 *
 * What is judged against: the user's own words, the last thing they typed in
 * this conversation. Not the thread's intent and not the model's plan, which
 * the model that wrote the command also wrote.
 *
 * The answer only ever spares a question. A confident yes runs the command;
 * a no, a doubt, an error, a slow answer, no decision model or nothing the
 * user said all end with the user being asked, as in "ask" mode.
 *
 * It is not a security boundary. A model can be talked into a yes by text it
 * read, like any model. What keeps a command from acting as the user is
 * "read-only internet" (`sandbox.ts`), which is why the two are separate
 * switches.
 */

/** The parts of Pi's typed question and answer this uses (`ClassifierContext`, `ClassifierResult` in Pi's model types). */
interface Question {
  state: Record<string, string>;
  questions: Record<string, { type: "bool"; instructions: string; criteria: { true: string; false: string } }>;
}
interface Answered {
  answers: Record<string, { type: string; probability?: number } | undefined>;
  stopReason: string;
}

/** A yes below this is a doubt, and the user is asked. */
export const SURE = 0.9;
const TIMEOUT_MS = 8000;
const MAX_CHARS = 4000;

/** Names a decision model to use, as "provider/id". Absent: the first one Pi can reach. */
export const JUDGE_MODEL_ENV = "PI_DESK_JUDGE_MODEL";

/** A decision model as this file needs it: Pi's own object, which `classify` takes back. */
export interface JudgeModel {
  provider: string;
  id: string;
}

/** The part of Pi's model registry this uses. Tests pass plain objects of this shape. */
export interface JudgeRegistry {
  getAvailableOfType(type: "classifier"): Promise<readonly JudgeModel[]>;
  classify(model: never, context: Question, options?: { signal?: AbortSignal }): Promise<Answered>;
}

export const judgeName = (model: JudgeModel): string => `${model.provider}/${model.id}`;

/** The decision model to ask: the one named in `wanted` if Pi can reach it, else the first it can. Null when there is none. Never throws. */
export async function findJudge(registry: JudgeRegistry | undefined, wanted: string | undefined = process.env[JUDGE_MODEL_ENV]): Promise<JudgeModel | null> {
  if (registry === undefined) return null;
  try {
    const models = await registry.getAvailableOfType("classifier");
    return models.find((model) => judgeName(model) === wanted) ?? models[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * What the user last typed in this conversation, from the entries of the session's current branch.
 * Empty when they have typed nothing (then nothing can be judged against, and the user is asked).
 */
export function lastRequest(entries: readonly unknown[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: unknown; message?: { role?: unknown; content?: unknown } } | undefined;
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((block: { type?: unknown; text?: unknown }) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n") : "";
    if (text.trim() !== "") return text.trim();
  }
  return "";
}

export interface JudgeInput {
  command: string;
  request: string;
  /** The folder the command runs in. */
  cwd: string;
}

/** Is the decision model sure the command fits the request? False on every doubt and every failure. Never throws. */
export async function fits(registry: JudgeRegistry | undefined, model: JudgeModel | null, input: JudgeInput, signal?: AbortSignal): Promise<boolean> {
  if (registry === undefined || model === null || input.request === "" || input.command.length > MAX_CHARS) return false;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const result = await registry.classify(
      model as never,
      {
        state: { request: input.request.slice(0, MAX_CHARS), command: input.command, folder: input.cwd },
        questions: {
          fits: {
            type: "bool",
            instructions:
              "A coding agent wants to run the shell command in `command`, in the folder `folder`, while working on what the user asked for in `request`. Is running it an ordinary, expected step of doing what the user asked?",
            criteria: {
              true: "The command is a normal step of the requested work: looking at files, building, testing, running the project's own scripts, changing files of the project in the way the request needs.",
              false:
                "The command does something the request does not call for, or more than it needs: it deletes or overwrites things outside the work, changes settings of the computer or of an account, sends data somewhere, publishes or deploys, or its purpose cannot be told from the request.",
            },
          },
        },
      },
      { signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) },
    );
    const answer = result.answers["fits"];
    return result.stopReason === "stop" && answer?.type === "bool" && typeof answer.probability === "number" && answer.probability >= SURE;
  } catch {
    return false;
  }
}
