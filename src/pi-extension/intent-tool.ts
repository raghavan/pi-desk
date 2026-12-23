/**
 * `set_intent`: how Pi keeps the thread's intent current (see `shared/intent.ts`).
 *
 * The tool changes nothing itself. It checks what Pi said and reports it to
 * Pi Desk on the extension's status channel, the way the permission gate
 * reports its decisions; the server applies it under the ownership rules and
 * the panel shows it. Outside Pi Desk (Pi's terminal UI) nobody would read the
 * report, so the tool says so and does nothing.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { INTENT_GUIDELINES, INTENT_STATUS_KEY, INTENT_TOOL, MAX_DONE_WHEN_CHARS, MAX_INTENT_CHARS, MAX_INTENT_TITLE_CHARS, MAX_INTENT_TITLE_WORDS, MAX_INTENT_WORDS, MAX_OPTIONS, MAX_QUESTION_CHARS, MAX_REASON_CHARS, countWords, encodeIntentCall, normalizeIntentCall } from "../shared/intent.ts";

/** The parts of Pi's tool context this uses. Tests pass plain objects of this shape. */
export interface IntentToolContext {
  mode?: string;
  ui: { setStatus(key: string, text: string | undefined): void };
}

/** What a call returns to Pi, as text. */
export function runIntentTool(toolCallId: string, params: unknown, ctx: IntentToolContext): string {
  const call = normalizeIntentCall(params);
  if (call === null) {
    return 'Nothing was recorded: "set", "refined" and "shifted" need intent, "unclear" needs question.';
  }
  const { intent, title } = params as Record<string, unknown>;
  // Everything that is wrong in one answer: a second try costs a step, a third is not worth one.
  const wrong: string[] = [];
  const words = typeof intent === "string" ? countWords(intent) : 0;
  if (words > MAX_INTENT_WORDS) wrong.push(`the intent has ${words} words and must have ${MAX_INTENT_WORDS} words or fewer`);
  const titleWords = typeof title === "string" ? countWords(title) : 0;
  if (titleWords > MAX_INTENT_TITLE_WORDS || (typeof title === "string" && title.trim().length > MAX_INTENT_TITLE_CHARS)) wrong.push(`the title is longer than ${MAX_INTENT_TITLE_WORDS} words or ${MAX_INTENT_TITLE_CHARS} characters`);
  else if (titleWords === 0 && (call.change === "set" || call.change === "shifted")) wrong.push(`"${call.change}" needs a title of two to ${MAX_INTENT_TITLE_WORDS} words`);
  if (wrong.length > 0) return `Nothing was recorded: ${wrong.join("; ")}. Call ${INTENT_TOOL} again.`;
  if (ctx.mode !== undefined && ctx.mode !== "rpc") return "Nothing was recorded: the intent is shown only in Pi Desk.";
  ctx.ui.setStatus(INTENT_STATUS_KEY, encodeIntentCall(call, toolCallId));
  if (call.change === "unclear") return "Recorded. The question is shown to the user with your answers to choose from. Carry on with your best guess; the answer comes as a message.";
  if (call.change === "same") return "Recorded.";
  return "Recorded. If the user wrote the current intent, a change is shown to them as a suggestion and their words stay.";
}

export function registerIntentTool(pi: Pick<ExtensionAPI, "registerTool">): void {
  pi.registerTool({
    name: INTENT_TOOL,
    label: "Set the intent",
    description: "Keep the intent of this conversation current: the one sentence Pi Desk shows at the top of its artifacts panel. Call it when the intent is first clear, and later only when it changed or you cannot tell what the user wants.",
    promptSnippet: "Keep the conversation's intent (shown to the user) current",
    promptGuidelines: [...INTENT_GUIDELINES],
    parameters: Type.Object({
      change: Type.Union([Type.Literal("set"), Type.Literal("same"), Type.Literal("refined"), Type.Literal("shifted"), Type.Literal("unclear")], {
        description: '"set": the first intent. "refined": the same goal, narrower or clearer. "shifted": the work moved to another goal. "unclear": you cannot tell what the user wants. "same": checked, it still holds.',
      }),
      title: Type.Optional(Type.String({ maxLength: MAX_INTENT_TITLE_CHARS * 3, description: `The conversation's name in the sidebar: two to ${MAX_INTENT_TITLE_WORDS} words. Needed for set and shifted; with refined, only if the old one no longer fits.` })),
      intent: Type.Optional(Type.String({ maxLength: MAX_INTENT_CHARS * 2, description: `The intent, one plain sentence of at most ${MAX_INTENT_WORDS} words. Needed for set, refined and shifted; with unclear, your best guess.` })),
      done_when: Type.Optional(Type.String({ maxLength: MAX_DONE_WHEN_CHARS * 2, description: "What finished looks like, in a few words." })),
      reason: Type.Optional(Type.String({ maxLength: MAX_REASON_CHARS * 2, description: "For shifted: one line on what the recent work was about." })),
      question: Type.Optional(Type.String({ maxLength: MAX_QUESTION_CHARS * 2, description: "For unclear: the one question the user should answer." })),
      options: Type.Optional(Type.Array(Type.String({ maxLength: 160 }), { maxItems: MAX_OPTIONS, description: "For unclear: two or three short answers to choose from." })),
    }),
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      return { content: [{ type: "text", text: runIntentTool(toolCallId, params, ctx) }], details: {} };
    },
  });
}
