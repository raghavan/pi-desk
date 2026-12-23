/**
 * A thread's intent: one sentence saying what the conversation is for, shown
 * at the top of the artifacts panel and kept current by Pi. With it comes a
 * short title (a few words), which names the thread in the sidebar and the
 * header unless you named it yourself.
 *
 * Pi Desk has no model of its own, so Pi writes the intent, with a tool of
 * its own (`set_intent`, see `pi-extension/intent-tool.ts`). Pi sees the
 * current intent with every prompt (the context note, `formatIntentNote`) and
 * calls the tool only when something changed: the goal got narrower
 * ("refined"), it moved somewhere else ("shifted"), or Pi cannot tell what you
 * want ("unclear", with a question). Pi Desk adds two cheap nudges of its own,
 * with no model: six of your messages without a check, and a change in a
 * folder this work had not touched. A nudge only asks Pi to look; it never
 * changes the intent.
 *
 * Who owns the words decides what a call may do (`applyIntentCall`):
 *  - Pi's intent: a refinement replaces it quietly; a shift replaces it and is
 *    shown with Keep new / Undo / Split.
 *  - Your intent (you wrote or edited it): Pi can point out drift but never act
 *    on it. A shift is shown as a suggestion under your words; a refinement is
 *    dropped. "Keep mine" holds that off until the work moves again.
 *
 * Both ends (the tool inside Pi, and the server) use this module; the
 * encoding of the tool's report is here and nowhere else.
 */

export const INTENT_TOOL = "set_intent";
/** The `setStatus` key the tool reports a call under (the same channel as the permission gate's reports). */
export const INTENT_STATUS_KEY = "pi-desk/intent";
const WIRE_PREFIX = "intent/1:";

export const MAX_INTENT_CHARS = 200;
/** An intent is a short headline: at most this many words. */
export const MAX_INTENT_WORDS = 12;
/** The short title that names the thread: it has to fit a line of the sidebar. */
export const MAX_INTENT_TITLE_WORDS = 5;
export const MAX_INTENT_TITLE_CHARS = 48;
/** A title kept to go back to may be the first line you wrote, which can be longer (`MAX_TITLE_CHARS` in `hub.ts`). */
const MAX_KEPT_TITLE_CHARS = 120;
export const MAX_DONE_WHEN_CHARS = 200;
export const MAX_REASON_CHARS = 240;
export const MAX_QUESTION_CHARS = 240;
export const MAX_OPTION_CHARS = 80;
export const MAX_OPTIONS = 3;
/** Your messages without an intent check before Pi is asked to look again. */
export const CHECK_EVERY = 6;
/** Folders remembered as "where this work is", per intent. */
const MAX_AREAS = 12;

export const INTENT_CHANGES = ["set", "same", "refined", "shifted", "unclear"] as const;
export type IntentChange = (typeof INTENT_CHANGES)[number];

/** One call of the tool, as it is reported to the server. */
export interface IntentCall {
  change: IntentChange;
  title?: string;
  intent?: string;
  doneWhen?: string;
  reason?: string;
  question?: string;
  options?: string[];
}

/** The thread's intent, as stored and as the page gets it. "Turns" count your messages in the thread. */
export interface ThreadIntent {
  /** The sentence. "" while Pi has not said yet (it may already have a question). */
  text: string;
  /** The short title that goes with the words. None when you wrote them: the thread then keeps the title it has. */
  title?: string;
  doneWhen?: string;
  /** Who owns the words: Pi may rewrite only its own. */
  by: "pi" | "you";
  /** When the words last changed, and when Pi last looked at them. */
  setTurn: number;
  checkedTurn: number;
  /** A refinement Pi made quietly: the chip says "updated" for that turn. */
  refinedTurn?: number;
  /** Pi replaced its own intent: shown with Keep new / Undo / Split until you choose. */
  changed?: { from: string; fromTitle?: string; fromDoneWhen?: string; reason?: string; turn: number };
  /** Pi thinks the work moved away from your intent: shown under your words until you choose. */
  suggestion?: { text: string; title?: string; doneWhen?: string; reason?: string; turn: number };
  /** Pi could not tell what you want. One at a time: a new one replaces it. */
  question?: { text: string; options: string[]; turn: number };
  /** You chose "Keep mine" (or undid a change): no suggestion until the work moves again. */
  keptTurn?: number;
  /** Folders changed since the words last changed: where this work is. */
  areas?: string[];
  /** A folder changed that this work had not touched: Pi is asked to check at the next prompt. */
  newArea?: string;
}

/** What you can do from the panel. */
export type IntentAction =
  | { action: "edit"; text: string; doneWhen?: string }
  | { action: "keep" }
  | { action: "undo" }
  | { action: "accept" }
  | { action: "keep-mine" }
  | { action: "answer"; answer: string }
  | { action: "dismiss-question" }
  | { action: "split" };

export const INTENT_ACTIONS = ["edit", "keep", "undo", "accept", "keep-mine", "answer", "dismiss-question", "split"] as const;

// ---- the wire ---------------------------------------------------------------------------

const clean = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  if (text === "") return undefined;
  if (text.length <= max) return text;
  // Cut by character (code point), not by UTF-16 unit: half an emoji is drawn as "�".
  let kept = "";
  for (const char of text) {
    if (kept.length + char.length > max - 1) break;
    kept += char;
  }
  return `${kept.trimEnd()}…`;
};

/** How many words a text has (runs of non-space). */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word !== "").length;
}

/** The text cut to `MAX_INTENT_WORDS` words, with "…" when something was cut. */
function capWords(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const words = text.split(" ");
  return words.length <= MAX_INTENT_WORDS ? text : `${words.slice(0, MAX_INTENT_WORDS).join(" ").replace(/[\s.,;:!?…-]+$/, "")}…`;
}

/** A call as the tool's parameters give it, checked and trimmed; null when it says nothing usable. */
export function normalizeIntentCall(value: unknown): IntentCall | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const change = record["change"];
  if (typeof change !== "string" || !(INTENT_CHANGES as readonly string[]).includes(change)) return null;
  // The tool asks Pi to rewrite a longer intent (`runIntentTool`); this cut is the last guard.
  const intent = capWords(clean(record["intent"], MAX_INTENT_CHARS));
  const title = clean(record["title"], MAX_INTENT_TITLE_CHARS);
  const doneWhen = clean(record["doneWhen"] ?? record["done_when"], MAX_DONE_WHEN_CHARS);
  const reason = clean(record["reason"], MAX_REASON_CHARS);
  const question = clean(record["question"], MAX_QUESTION_CHARS);
  const options = Array.isArray(record["options"])
    ? [...new Set(record["options"].map((option) => clean(option, MAX_OPTION_CHARS)).filter((option): option is string => option !== undefined))].slice(0, MAX_OPTIONS)
    : [];
  const call: IntentCall = {
    change: change as IntentChange,
    ...(title !== undefined ? { title } : {}),
    ...(intent !== undefined ? { intent } : {}),
    ...(doneWhen !== undefined ? { doneWhen } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(options.length > 0 ? { options } : {}),
  };
  // A change of words needs the words, a question needs the question.
  if ((call.change === "set" || call.change === "refined" || call.change === "shifted") && call.intent === undefined) return null;
  if (call.change === "unclear" && call.question === undefined) return null;
  return call;
}

export function encodeIntentCall(call: IntentCall, toolCallId: string): string {
  return `${WIRE_PREFIX}${JSON.stringify({ ...call, toolCallId })}`;
}

export function decodeIntentCall(text: string | undefined): IntentCall | null {
  if (text === undefined || !text.startsWith(WIRE_PREFIX)) return null;
  try {
    return normalizeIntentCall(JSON.parse(text.slice(WIRE_PREFIX.length)));
  } catch {
    return null;
  }
}

// ---- the rules -------------------------------------------------------------------------

/** Drop the parts that describe a choice already made. */
function settled(intent: ThreadIntent): ThreadIntent {
  const { changed: _changed, suggestion: _suggestion, refinedTurn: _refined, ...rest } = intent;
  return rest;
}

/** The intent after a call of Pi's at your `turn`th message. */
export function applyIntentCall(current: ThreadIntent | undefined, call: IntentCall, turn: number): ThreadIntent {
  const base: ThreadIntent = current ?? { text: "", by: "pi", setTurn: turn, checkedTurn: turn };
  const { newArea, ...rest } = base;
  let next: ThreadIntent = { ...rest, checkedTurn: turn };
  // A question asked before one of your messages has had its chance: Pi looked again and did not ask it again.
  if (next.question !== undefined && turn > next.question.turn && call.change !== "unclear") delete next.question;
  // New words without a title keep the one there is: a title a little behind says more than none.
  const words = (text: string, doneWhen: string | undefined): ThreadIntent => {
    const { doneWhen: _old, areas: _areas, ...without } = next;
    return { ...without, text, ...(call.title !== undefined ? { title: call.title } : {}), ...(doneWhen !== undefined ? { doneWhen } : {}), setTurn: turn, areas: [] };
  };

  switch (call.change) {
    case "same":
      return next;
    case "set":
    case "refined":
    case "shifted": {
      const text = call.intent!;
      if (next.text === "") return words(text, call.doneWhen); // the first intent: nothing to compare with
      if (text === next.text && call.doneWhen === next.doneWhen) return next.by === "pi" && call.title !== undefined ? { ...next, title: call.title } : next;
      if (next.by === "you") {
        // Your words stay. A shift is put to you, unless you said to keep yours and the work has not moved since.
        if (call.change === "refined") return next;
        const kept = next.keptTurn !== undefined && turn - next.keptTurn < CHECK_EVERY && newArea === undefined;
        if (kept) return next;
        const { keptTurn: _kept, ...open } = next;
        return { ...open, suggestion: { text, ...(call.title !== undefined ? { title: call.title } : {}), ...(call.doneWhen !== undefined ? { doneWhen: call.doneWhen } : {}), ...(call.reason !== undefined ? { reason: call.reason } : {}), turn } };
      }
      if (call.change === "shifted") {
        // The first words of a run of changes are what Undo goes back to.
        const from = next.changed ?? { from: next.text, ...(next.title !== undefined ? { fromTitle: next.title } : {}), ...(next.doneWhen !== undefined ? { fromDoneWhen: next.doneWhen } : {}) };
        next = words(text, call.doneWhen);
        delete next.refinedTurn;
        if (call.title === undefined) delete next.title; // the old goal's title does not name the new one
        return { ...next, changed: { from: from.from, ...(from.fromTitle !== undefined ? { fromTitle: from.fromTitle } : {}), ...(from.fromDoneWhen !== undefined ? { fromDoneWhen: from.fromDoneWhen } : {}), ...(call.reason !== undefined ? { reason: call.reason } : {}), turn } };
      }
      return { ...words(text, call.doneWhen), refinedTurn: turn };
    }
    case "unclear": {
      // Pi carries on with its best guess, which may be its first intent.
      if (next.text === "" && call.intent !== undefined) next = words(call.intent, call.doneWhen);
      return { ...next, question: { text: call.question!, options: call.options ?? [], turn } };
    }
  }
}

/** The intent after something you did in the panel at your `turn`th message. Throws a message fit to show when it cannot be done. */
export function applyIntentAction(current: ThreadIntent | undefined, action: IntentAction, turn: number): ThreadIntent {
  if (action.action === "edit") {
    const text = clean(action.text, MAX_INTENT_CHARS);
    if (text === undefined) throw new Error("An intent needs a sentence.");
    if (countWords(text) > MAX_INTENT_WORDS) throw new Error(`Keep the intent to ${MAX_INTENT_WORDS} words or fewer.`);
    const doneWhen = clean(action.doneWhen, MAX_DONE_WHEN_CHARS);
    const { keptTurn: _kept, title: _title, doneWhen: _old, areas: _areas, newArea: _new, ...rest } = settled(current ?? { text: "", by: "you", setTurn: turn, checkedTurn: turn });
    return { ...rest, text, ...(doneWhen !== undefined ? { doneWhen } : {}), by: "you", setTurn: turn, areas: [] };
  }
  if (current === undefined) throw new Error("This thread has no intent yet.");
  switch (action.action) {
    case "keep":
      return settled(current);
    case "undo": {
      if (current.changed === undefined) return current;
      const { title: _title, doneWhen: _doneWhen, areas: _areas, ...rest } = settled(current);
      // Undoing Pi's change is a choice of words: from now on they are yours, so Pi cannot flip them back.
      return { ...rest, text: current.changed.from, ...(current.changed.fromTitle !== undefined ? { title: current.changed.fromTitle } : {}), ...(current.changed.fromDoneWhen !== undefined ? { doneWhen: current.changed.fromDoneWhen } : {}), by: "you", setTurn: turn, keptTurn: turn, areas: [] };
    }
    case "accept": {
      if (current.suggestion === undefined) return current;
      const { title: _title, doneWhen: _doneWhen, areas: _areas, keptTurn: _kept, ...rest } = settled(current);
      return { ...rest, text: current.suggestion.text, ...(current.suggestion.title !== undefined ? { title: current.suggestion.title } : {}), ...(current.suggestion.doneWhen !== undefined ? { doneWhen: current.suggestion.doneWhen } : {}), by: "you", setTurn: turn, areas: [] };
    }
    case "keep-mine":
      return { ...settled(current), keptTurn: turn };
    case "answer":
    case "dismiss-question": {
      const { question: _question, ...rest } = current;
      return rest;
    }
    case "split":
      // The detour goes to a thread of its own; this one goes back to what it was for.
      if (current.changed !== undefined) return applyIntentAction(current, { action: "undo" }, turn);
      if (current.suggestion !== undefined) return applyIntentAction(current, { action: "keep-mine" }, turn);
      return current;
  }
}

/** What the detour of a split is about: the new words, or null when there is nothing to split off. */
export function splitIntent(current: ThreadIntent | undefined): { text: string; title?: string; doneWhen?: string; by: "pi" | "you" } | null {
  if (current?.changed !== undefined) return { text: current.text, ...(current.title !== undefined ? { title: current.title } : {}), ...(current.doneWhen !== undefined ? { doneWhen: current.doneWhen } : {}), by: current.by };
  if (current?.suggestion !== undefined) return { text: current.suggestion.text, ...(current.suggestion.title !== undefined ? { title: current.suggestion.title } : {}), ...(current.suggestion.doneWhen !== undefined ? { doneWhen: current.suggestion.doneWhen } : {}), by: "pi" };
  return null;
}

/**
 * A file was changed in `folder` (relative to the thread's folder, or absolute outside it). The first folders
 * after the words changed say where the work is; a later new one asks Pi to check at the next prompt.
 */
export function noteChangedFolder(current: ThreadIntent | undefined, folder: string): ThreadIntent | undefined {
  if (current === undefined || current.text === "" || folder === "") return current;
  const areas = current.areas ?? [];
  if (areas.includes(folder)) return current;
  // Two folders together are still one piece of work (a client and its server); a third one is news.
  const news = areas.length >= 2 && current.newArea === undefined ? { newArea: folder } : {};
  return { ...current, areas: [...areas, folder].slice(-MAX_AREAS), ...news };
}

/** The folder a changed file counts under: its first two folders inside the thread's folder. */
export function areaOf(path: string, cwd: string): string {
  const inside = cwd !== "" && (path === cwd || path.startsWith(cwd.endsWith("/") ? cwd : `${cwd}/`));
  const rel = inside ? path.slice(cwd.length).replace(/^\/+/, "") : path;
  const parts = rel.split("/").filter((part) => part !== "" && part !== ".");
  parts.pop(); // the file itself
  if (parts.length === 0) return inside ? "." : "/";
  return inside ? parts.slice(0, 2).join("/") : `/${parts.slice(0, 4).join("/")}`;
}

/** What the panel should draw attention to, if anything. */
export function needsYou(intent: ThreadIntent | undefined): "question" | "changed" | "suggestion" | null {
  if (intent === undefined) return null;
  if (intent.question !== undefined) return "question";
  if (intent.changed !== undefined) return "changed";
  if (intent.suggestion !== undefined) return "suggestion";
  return null;
}

/**
 * Whether what the intent asks was asked since your last message. Sending the next one is an answer too: Pi's change
 * stays and nothing is put in your way again. The choices stay with the sentence in the panel until you make one.
 */
export function asksNow(intent: ThreadIntent | undefined, turn: number): boolean {
  const asked = intent?.question?.turn ?? intent?.changed?.turn ?? intent?.suggestion?.turn;
  return asked !== undefined && turn <= asked;
}

/** The intent as the page gets it: the bookkeeping stays on the server. */
export function intentForPage(intent: ThreadIntent): ThreadIntent {
  const { areas: _areas, newArea: _newArea, ...shown } = intent;
  return shown;
}

/** The message sent to Pi when you answer its question from the panel. */
export function answerMessage(question: string, answer: string): string {
  return `About your question "${question}": ${answer}`;
}

// ---- what Pi is told with each prompt ---------------------------------------------------

const NOTE_OPEN = "[Intent of this thread";
const NOTE_CLOSE = " (end of intent note)]";

/** The note about the intent, sent with your `turn`th message. Short: it goes with every prompt. */
export function formatIntentNote(intent: ThreadIntent | undefined, turn: number): string {
  const lines: string[] = [];
  if (intent === undefined || intent.text === "") {
    lines.push(`${NOTE_OPEN}: none yet. When you understand what the user wants from this conversation, call ${INTENT_TOOL} with change "set".`);
  } else {
    const done = intent.doneWhen === undefined ? "" : ` Done when: ${JSON.stringify(intent.doneWhen)}.`;
    lines.push(`${NOTE_OPEN}, ${intent.by === "you" ? "written by the user" : "set by you"}: ${JSON.stringify(intent.text)}.${done}`);
    if (intent.by === "you") lines.push(`The user wrote it, so it is never rewritten. If the work has moved away from it, call ${INTENT_TOOL} with change "shifted" and a reason: it is shown to the user as a suggestion.`);
    const since = turn - intent.checkedTurn;
    if (intent.newArea !== undefined) lines.push(`Since it was set, files were changed in ${JSON.stringify(intent.newArea)}, a folder this work had not touched. At the end of this turn, check whether the intent still holds and call ${INTENT_TOOL} ("same" if it does).`);
    else if (since >= CHECK_EVERY) lines.push(`It was last checked ${since} messages ago. At the end of this turn, check whether it still holds and call ${INTENT_TOOL} ("same" if it does).`);
  }
  if (intent?.question !== undefined) lines.push(`You asked the user: ${JSON.stringify(intent.question.text)}. It is not answered yet; carry on with your best guess.`);
  return `${lines.join(" ")}${NOTE_CLOSE}`;
}

/** Take the intent note off the front of a message (it is not shown on the prompt). */
export function stripIntentNote(text: string): string {
  if (!text.startsWith(NOTE_OPEN)) return text;
  const end = text.indexOf(NOTE_CLOSE);
  if (end === -1) return text;
  return text.slice(end + NOTE_CLOSE.length).replace(/^\n{1,2}/, "");
}

/** How Pi is told to use the tool: in its system prompt, through the tool's guidelines. */
export const INTENT_GUIDELINES: readonly string[] = [
  `Pi Desk shows the intent of this conversation (one sentence on what it is trying to achieve) at the top of its artifacts panel, and names the conversation in the sidebar with a short title. You keep it current with ${INTENT_TOOL}. Every prompt comes with a note saying what the intent is now.`,
  `Call ${INTENT_TOOL} with change "set" once you understand what the user wants, usually after the first message. Write the intent as a goal in plain words, one sentence of at most ${MAX_INTENT_WORDS} words ("Show the chat's intent at the top of the artifacts panel"), not as a task list. Give a title with it: two to ${MAX_INTENT_TITLE_WORDS} words that tell this conversation apart in a list ("Intent in artifacts panel"). Add done_when when it is clear what finished looks like.`,
  `After that, call it only when something changed, at the end of a turn, at most once a turn: "refined" when the goal got narrower or clearer, "shifted" when the work moved to a different goal (give a one-line reason naming what the recent work was about), "unclear" when you cannot tell what the user wants (give a question and two or three short answers to choose from, then carry on with your best guess: never stop to wait). Call "same" only when the note asks you to check and the intent still holds. Do not call it when nothing changed.`,
  `Never mention the tool or the note in your answer unless the user asks about them.`,
];

// ---- reading it back ---------------------------------------------------------------------

const turnOr = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 1e7 ? value : undefined);
const asRecord = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** An intent as stored, checked field by field; null when it is not one. Parts that do not check out are dropped. */
export function parseIntent(value: unknown): ThreadIntent | null {
  const record = asRecord(value);
  if (record === null || typeof record["text"] !== "string" || record["text"].length > MAX_INTENT_CHARS) return null;
  const setTurn = turnOr(record["setTurn"]);
  const checkedTurn = turnOr(record["checkedTurn"]);
  if (setTurn === undefined || checkedTurn === undefined) return null;
  const title = clean(record["title"], MAX_KEPT_TITLE_CHARS);
  const doneWhen = clean(record["doneWhen"], MAX_DONE_WHEN_CHARS);
  const refinedTurn = turnOr(record["refinedTurn"]);
  const keptTurn = turnOr(record["keptTurn"]);
  const changedRecord = asRecord(record["changed"]);
  const changedFrom = clean(changedRecord?.["from"], MAX_INTENT_CHARS);
  const changedTurn = turnOr(changedRecord?.["turn"]);
  const changedFromTitle = clean(changedRecord?.["fromTitle"], MAX_KEPT_TITLE_CHARS);
  const changedFromDoneWhen = clean(changedRecord?.["fromDoneWhen"], MAX_DONE_WHEN_CHARS);
  const changedReason = clean(changedRecord?.["reason"], MAX_REASON_CHARS);
  const suggestionRecord = asRecord(record["suggestion"]);
  const suggestionText = clean(suggestionRecord?.["text"], MAX_INTENT_CHARS);
  const suggestionTurn = turnOr(suggestionRecord?.["turn"]);
  const suggestionTitle = clean(suggestionRecord?.["title"], MAX_INTENT_TITLE_CHARS);
  const suggestionDoneWhen = clean(suggestionRecord?.["doneWhen"], MAX_DONE_WHEN_CHARS);
  const suggestionReason = clean(suggestionRecord?.["reason"], MAX_REASON_CHARS);
  const questionRecord = asRecord(record["question"]);
  const questionText = clean(questionRecord?.["text"], MAX_QUESTION_CHARS);
  const questionTurn = turnOr(questionRecord?.["turn"]);
  const questionOptions = Array.isArray(questionRecord?.["options"]) ? (questionRecord["options"] as unknown[]).map((option) => clean(option, MAX_OPTION_CHARS)).filter((option): option is string => option !== undefined).slice(0, MAX_OPTIONS) : [];
  const areas = Array.isArray(record["areas"]) ? (record["areas"] as unknown[]).filter((area): area is string => typeof area === "string" && area.length <= 400).slice(-MAX_AREAS) : [];
  const newArea = typeof record["newArea"] === "string" && record["newArea"].length <= 400 ? record["newArea"] : undefined;
  return {
    text: record["text"],
    ...(title !== undefined ? { title } : {}),
    ...(doneWhen !== undefined ? { doneWhen } : {}),
    // Anything but "pi" is yours: a damaged record must not let Pi rewrite your words.
    by: record["by"] === "pi" ? "pi" : "you",
    setTurn,
    checkedTurn,
    ...(refinedTurn !== undefined ? { refinedTurn } : {}),
    ...(changedFrom !== undefined && changedTurn !== undefined ? { changed: { from: changedFrom, ...(changedFromTitle !== undefined ? { fromTitle: changedFromTitle } : {}), ...(changedFromDoneWhen !== undefined ? { fromDoneWhen: changedFromDoneWhen } : {}), ...(changedReason !== undefined ? { reason: changedReason } : {}), turn: changedTurn } } : {}),
    ...(suggestionText !== undefined && suggestionTurn !== undefined ? { suggestion: { text: suggestionText, ...(suggestionTitle !== undefined ? { title: suggestionTitle } : {}), ...(suggestionDoneWhen !== undefined ? { doneWhen: suggestionDoneWhen } : {}), ...(suggestionReason !== undefined ? { reason: suggestionReason } : {}), turn: suggestionTurn } } : {}),
    ...(questionText !== undefined && questionTurn !== undefined ? { question: { text: questionText, options: questionOptions, turn: questionTurn } } : {}),
    ...(keptTurn !== undefined ? { keptTurn } : {}),
    areas,
    ...(newArea !== undefined ? { newArea } : {}),
  };
}

/** A panel action as the page sends it, checked; null when it is not one. */
export function parseIntentAction(value: unknown): IntentAction | null {
  const record = asRecord(value);
  const action = record?.["action"];
  if (record === null || typeof action !== "string" || !(INTENT_ACTIONS as readonly string[]).includes(action)) return null;
  if (action === "edit") {
    if (typeof record["text"] !== "string" || record["text"].length > MAX_INTENT_CHARS * 2) return null;
    const doneWhen = typeof record["doneWhen"] === "string" && record["doneWhen"].length <= MAX_DONE_WHEN_CHARS * 2 ? record["doneWhen"] : undefined;
    return { action, text: record["text"], ...(doneWhen !== undefined ? { doneWhen } : {}) };
  }
  if (action === "answer") {
    const answer = clean(record["answer"], 2000);
    return answer === undefined ? null : { action, answer };
  }
  return { action } as IntentAction;
}
