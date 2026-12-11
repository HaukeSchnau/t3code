import {
  TextGenerationError,
  THREAD_ASK_OPTION_MAX_LENGTH,
  THREAD_ASK_OPTIONS_MAX,
  THREAD_ASK_TEXT_MAX_LENGTH,
  THREAD_ASK_WHY_MAX_LENGTH,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const isTextGenerationError = Schema.is(TextGenerationError);
const decodeJsonThreadTitle = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String })),
);

export function toJsonSchemaObject(schema: Schema.Top): unknown {
  const document = Schema.toJsonSchemaDocument(Schema.toType(schema), {
    onExcessProperty: "error",
  });
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    return { ...document.schema, $defs: document.definitions };
  }
  return document.schema;
}

export function limitSection(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = value.charCodeAt(maxChars - 1);
  const truncated = value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
  return `${truncated}\n\n[truncated]`;
}

export function sanitizeCommitSubject(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const withoutTrailingPeriod = singleLine.replace(/[.]+$/g, "").trim();
  if (withoutTrailingPeriod.length === 0) {
    return "Update project files";
  }

  if (withoutTrailingPeriod.length <= 72) {
    return withoutTrailingPeriod;
  }
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
    withoutTrailingPeriod,
  );
  let subject = "";
  for (const { segment } of segments) {
    if (subject.length + segment.length > 72) break;
    subject += segment;
  }
  return subject.trimEnd() || "Update project files";
}

export function sanitizePrTitle(raw: string): string {
  const singleLine = raw.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  if (singleLine.length > 0) {
    return singleLine;
  }
  return "Update project changes";
}

const MAX_THREAD_TITLE_CHARS = 120;

export function sanitizeThreadTitle(raw: string): string {
  // Unwrap a JSON-formatted title before truncation can cut off the closing brace.
  const decoded = decodeJsonThreadTitle(raw);
  const title = Option.isSome(decoded) ? decoded.value.title : raw;
  const normalized = title
    .trim()
    .split(/\r?\n/g)[0]
    ?.trim()
    .replace(/^(['"`])((?:(?!\1).)*)\1$/, "$2")
    .trim()
    .replace(/\s+/g, " ");

  if (!normalized || normalized.trim().length === 0) {
    return "New thread";
  }

  if (normalized.length <= MAX_THREAD_TITLE_CHARS) {
    return normalized;
  }

  let end = MAX_THREAD_TITLE_CHARS - 3;
  const previous = normalized.charCodeAt(end - 1);
  const next = normalized.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${normalized.slice(0, end).trimEnd()}...`;
}

/** One line of at most `max` characters; empty when the model gave none. */
function sanitizeAskLine(raw: string, max: number): string {
  const normalized = raw
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim();
  if (normalized.length <= max) return normalized;
  let end = max - 3;
  const previous = normalized.charCodeAt(end - 1);
  if (previous >= 0xd800 && previous <= 0xdbff) end -= 1;
  return `${normalized.slice(0, end).trimEnd()}...`;
}

// Models add a way out the message never offered; as a button it says nothing the user can't type.
// One the message itself offers ("Not now, rotate on Monday") is a real choice and stays.
const ESCAPE_OPTION =
  /^(?:neither|none of (?:these|them|the above)|not now|let me (?:decide|think)|i'll decide|decide later|(?:you )?(?:pick|choose|decide)(?: one)? for me)\b/i;

// Models and messages write "I’ll" as often as "I'll"; both match, and the option keeps its own.
const straightApostrophes = (text: string) => text.replace(/[\u2018\u2019\u02bc]/g, "'");

function inventedEscape(option: string, finalMessage: string): boolean {
  const escape = ESCAPE_OPTION.exec(straightApostrophes(option));
  return (
    escape !== null &&
    !straightApostrophes(finalMessage).toLowerCase().includes(escape[0].toLowerCase())
  );
}

/**
 * The detector's reply as an ask: one-line decision and why, the distinct options the message
 * offered, and nothing when the turn does not wait. `alreadyAsked` counts only when the prompt
 * listed open asks.
 */
export function sanitizeTurnEndAskResult(
  generated: {
    readonly waitsOnUser: boolean;
    readonly ask: string;
    readonly alreadyAsked?: boolean | undefined;
    readonly options?: ReadonlyArray<string> | undefined;
    readonly stakes?: string | undefined;
  },
  openAskCount: number,
  /** The message the options come from. */
  finalMessage = "",
) {
  if (!generated.waitsOnUser) {
    return { waitsOnUser: false, alreadyAsked: false, ask: "", options: [], why: "" };
  }
  const options: Array<string> = [];
  for (const raw of generated.options ?? []) {
    const option = sanitizeAskLine(raw, THREAD_ASK_OPTION_MAX_LENGTH);
    if (
      option !== "" &&
      !inventedEscape(option, finalMessage) &&
      !options.some((kept) => kept.toLowerCase() === option.toLowerCase())
    ) {
      options.push(option);
    }
  }
  return {
    waitsOnUser: true,
    alreadyAsked: openAskCount > 0 && generated.alreadyAsked === true,
    ask: sanitizeAskLine(generated.ask, THREAD_ASK_TEXT_MAX_LENGTH),
    // A lone option is no choice.
    options: options.length < 2 ? [] : options.slice(0, THREAD_ASK_OPTIONS_MAX),
    why: sanitizeAskLine(generated.stakes ?? "", THREAD_ASK_WHY_MAX_LENGTH),
  };
}

function cliLabel(cliName: string): string {
  const capitalized = cliName.charAt(0).toUpperCase() + cliName.slice(1);
  return `${capitalized} CLI (\`${cliName}\`)`;
}

export function normalizeCliError(
  cliName: string,
  operation: string,
  error: unknown,
  fallback: string,
): TextGenerationError {
  if (isTextGenerationError(error)) {
    return error;
  }

  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (
      error.message.includes(`Command not found: ${cliName}`) ||
      lower.includes(`spawn ${cliName}`) ||
      lower.includes("enoent")
    ) {
      return new TextGenerationError({
        operation,
        detail: `${cliLabel(cliName)} is required but not available on PATH.`,
        cause: error,
      });
    }
    return new TextGenerationError({
      operation,
      detail: fallback,
      cause: error,
    });
  }

  return new TextGenerationError({
    operation,
    detail: fallback,
    cause: error,
  });
}
