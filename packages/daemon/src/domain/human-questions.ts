// #193 — structured questions a decision may carry: 1–4 questions, each with 2–4 options the
// human can click in Slack. The validated shape is stored on the item; each click records one
// answer, and the decision resolves once every question has one. Limits follow Slack Block Kit:
// a button's plain_text is at most 75 characters.

export interface HumanQuestionOption {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface HumanQuestion {
  id: string;
  question: string;
  options: HumanQuestionOption[];
}

/** A whole thread reply, not a button choice or a human-selected question. */
export interface TypedHumanReply {
  kind: "typed-reply";
  text: string;
  placement: "first-unanswered";
  /** Other question slots still empty immediately after this reply's placement. */
  unansweredCount?: number | undefined;
}

/** questionId → chosen optionId (string) or explicitly tagged whole typed reply. */
export type HumanAnswers = Record<string, string | TypedHumanReply>;

/** The outcome of recording one clicked answer (QueueRepository.recordHumanAnswer). */
export type RecordHumanAnswerResult =
  | { status: "recorded"; answers: HumanAnswers; complete: boolean; questions: HumanQuestion[] }
  /** answerOnRecord: the decision is no longer pending, and this asked human's clicked answer is the one it holds. */
  | { status: "not-applicable"; reason: string; answerOnRecord?: true };

export const MAX_HUMAN_QUESTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
export const MAX_OPTION_LABEL = 75; // Slack button text limit
export const MAX_QUESTION_TEXT = 500;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const ID_RULE = 'id must be 1–40 letters, digits, "-" or "_".';

export type HumanQuestionsParse = { ok: true; questions: HumanQuestion[] } | { ok: false; error: string };

/** Validate an authored questions value. Returns a normalized copy (only known fields kept). */
export function parseHumanQuestions(value: unknown): HumanQuestionsParse {
  const fail = (error: string): HumanQuestionsParse => ({ ok: false, error });
  if (!Array.isArray(value)) return fail("humanQuestions must be an array of questions.");
  if (value.length < 1 || value.length > MAX_HUMAN_QUESTIONS) return fail(`Ask 1 to ${String(MAX_HUMAN_QUESTIONS)} questions (got ${String(value.length)}).`);
  const questionIds: Set<string> = new Set();
  const questions: HumanQuestion[] = [];
  for (const [questionIndex, raw] of value.entries()) {
    const q = (raw ?? {}) as Record<string, unknown>;
    const where = `question ${String(questionIndex + 1)}`;
    if (typeof q["id"] !== "string" || !ID_PATTERN.test(q["id"])) return fail(`${where}: ${ID_RULE}`);
    if (questionIds.has(q["id"])) return fail(`${where}: duplicate question id "${q["id"]}".`);
    questionIds.add(q["id"]);
    if (typeof q["question"] !== "string" || !q["question"].trim()) return fail(`${where}: question text is required.`);
    if (q["question"].length > MAX_QUESTION_TEXT) return fail(`${where}: question text is over ${String(MAX_QUESTION_TEXT)} characters.`);
    if (!Array.isArray(q["options"]) || q["options"].length < MIN_OPTIONS || q["options"].length > MAX_OPTIONS) {
      return fail(`${where}: give ${String(MIN_OPTIONS)} to ${String(MAX_OPTIONS)} options.`);
    }
    const optionIds: Set<string> = new Set();
    const options: HumanQuestionOption[] = [];
    let recommended = 0;
    for (const [optionIndex, rawOption] of q["options"].entries()) {
      const o = (rawOption ?? {}) as Record<string, unknown>;
      const optionWhere = `${where} option ${String(optionIndex + 1)}`;
      if (typeof o["id"] !== "string" || !ID_PATTERN.test(o["id"])) return fail(`${optionWhere}: ${ID_RULE}`);
      if (optionIds.has(o["id"])) return fail(`${optionWhere}: duplicate option id "${o["id"]}".`);
      optionIds.add(o["id"]);
      if (typeof o["label"] !== "string" || !o["label"].trim()) return fail(`${optionWhere}: label is required.`);
      if (o["label"].length > MAX_OPTION_LABEL) return fail(`${optionWhere}: label is over Slack's ${String(MAX_OPTION_LABEL)}-character button limit.`);
      if (o["recommended"] != null && typeof o["recommended"] !== "boolean") return fail(`${optionWhere}: recommended must be true or false.`);
      if (o["recommended"]) recommended++;
      options.push(o["recommended"] ? { id: o["id"], label: o["label"], recommended: true } : { id: o["id"], label: o["label"] });
    }
    if (recommended > 1) return fail(`${where}: mark at most one option as recommended.`);
    questions.push({ id: q["id"], question: q["question"], options });
  }
  return { ok: true, questions };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode a stored `human_questions` JSON value; returns `null` when shape does not match `HumanQuestion[]`. */
export function decodeStoredHumanQuestions(value: unknown): HumanQuestion[] | null {
  const parsed = parseHumanQuestions(value);
  return parsed.ok ? parsed.questions : null;
}

/** Decode a stored `human_answers` JSON value; returns `null` on non-object or malformed entry values. */
export function decodeHumanAnswers(value: unknown): HumanAnswers | null {
  if (!isPlainRecord(value)) return null;
  const answers: HumanAnswers = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      answers[key] = entry;
      continue;
    }
    if (
      isPlainRecord(entry)
      && entry["kind"] === "typed-reply"
      && typeof entry["text"] === "string"
      && entry["placement"] === "first-unanswered"
    ) {
      answers[key] = typeof entry["unansweredCount"] === "number"
        ? { kind: "typed-reply", text: entry["text"], placement: "first-unanswered", unansweredCount: entry["unansweredCount"] }
        : { kind: "typed-reply", text: entry["text"], placement: "first-unanswered" };
      continue;
    }
    return null;
  }
  return answers;
}

/** The recorded answer for a question. Own keys only: a question id like "constructor" must
 *  not read the inherited Object.prototype member as an answer. */
function ownAnswer(answers: HumanAnswers, questionId: string): string | TypedHumanReply | undefined {
  return Object.prototype.hasOwnProperty.call(answers, questionId) ? answers[questionId] : undefined;
}

export function describeTypedReplyPlacement(question: HumanQuestion, reply: TypedHumanReply): string {
  const remaining = typeof reply.unansweredCount === "number"
    ? `${String(reply.unansweredCount)} question${reply.unansweredCount === 1 ? "" : "s"} left unanswered`
    : "remaining question count unavailable";
  return `Whole typed reply, automatically placed under first unanswered question ${JSON.stringify(question.question)}; ${remaining}`;
}

/** Button choices use option labels; typed replies keep their words and placement provenance. */
export function formatHumanAnswers(questions: readonly HumanQuestion[], answers: HumanAnswers): string[] {
  return questions.flatMap((q) => {
    const answer = ownAnswer(answers, q.id);
    if (answer == null) return [];
    if (typeof answer !== "string") return [`${describeTypedReplyPlacement(q, answer)}: ${answer.text}`];
    return [`${q.question}: ${q.options.find((o) => o.id === answer)?.label ?? answer}`];
  });
}

/** The questions still waiting for an answer. */
export function unansweredQuestions(questions: readonly HumanQuestion[], answers: HumanAnswers): HumanQuestion[] {
  return questions.filter((q) => ownAnswer(answers, q.id) == null);
}
