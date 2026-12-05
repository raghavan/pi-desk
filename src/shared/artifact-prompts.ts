/**
 * What Pi is asked when you press "Make explainer" and its neighbours.
 *
 * Pi Desk does not write artifacts itself: it has no model. It asks Pi, in
 * the thread, with the place and the shape spelled out, and then shows what
 * Pi saved. The request is an ordinary message in the conversation, so you
 * can see exactly what was asked.
 */
import type { ArtifactRequest } from "./hub.ts";

const CARE = "Write only what this conversation and the code show. Leave out secrets, tokens, personal data and the text of the conversation itself.";
const SVG_RULES = "The SVG is one self-contained file: viewBox 0 0 960 540, background #26262e, text #e4e2dd in a plain sans-serif at 18px or larger, lines and accents #6fc2a4 and #d9a657. No scripts, no links, no images or fonts from elsewhere.";

/** The message sent to Pi. `dir` is the thread's work folder in the knowledge base (it exists and Pi may write in it). */
export function artifactPrompt(kind: ArtifactRequest, dir: string): string {
  switch (kind) {
    case "explainer":
      return [
        "Make an explainer for this thread: a short narrated walkthrough for someone who was not here.",
        "",
        `Save the script as ${dir}/explainer/script.json, in exactly this shape:`,
        "",
        '{"title": "…", "scenes": [{"id": "what-was-wrong", "title": "What was wrong", "image": "what-was-wrong.svg", "beats": [{"text": "One sentence, as it will be spoken."}]}]}',
        "",
        "- 4 to 6 scenes, in this order where they apply: what was wanted or wrong, how the parts fit together, what was built, what was tested, what is left.",
        "- 2 to 4 beats in a scene. A beat is one plain sentence of at most 30 words, written to be read aloud. No lists, no code, no file paths in a beat.",
        '- A scene id is lowercase letters, digits and hyphens. If a word is said differently from how it is written, add "say" to the beat with the spoken spelling.',
        `- For each scene that a picture helps, draw one and save it beside the script as <scene id>.svg, and name it in "image". ${SVG_RULES}`,
        "",
        CARE,
      ].join("\n");
    case "data-flow":
    case "architecture": {
      const what = kind === "data-flow" ? "a data flow diagram: where the data in this work starts, what each step does to it, and where it ends up" : "an architecture diagram: the parts this work touches, what each is responsible for, and which talks to which";
      return [
        `Draw ${what}.`,
        "",
        `Save it as ${dir}/diagrams/${kind}.svg. ${SVG_RULES}`,
        "Boxes with short labels, arrows with a word or two on them where the label adds something. At most about twelve boxes: leave out what does not matter to this work.",
        "",
        `Then save a short key as ${dir}/diagrams/${kind}.md: a "# " heading, and one line for each box saying what it is and where in the code it lives.`,
        "",
        CARE,
      ].join("\n");
    }
    case "problems":
      return [
        "Write up the problems met in this thread and what was done about each.",
        "",
        `Save it as ${dir}/problems.md. If the file exists, read it first and bring it up to date instead of starting again.`,
        "",
        'Start with "# Problems and solutions". Then one checklist line for each problem: "- [x] " for one that is solved, "- [ ] " for one that is still open. On the line: the problem in a few words, then " → ", then the solution or the current state. Under a line, indented, at most three short lines of detail: the cause, the fix and where it is, how it was checked.',
        "",
        CARE,
      ].join("\n");
  }
}
