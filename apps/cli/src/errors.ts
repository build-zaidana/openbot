import { localizeSourceText, resolveLocale } from "@openbot/i18n";
import { redactSecrets } from "@openbot/logging";
import { Schema } from "effect";
import { sanitizeTerminalText } from "./terminal-safety";

export class CliUsageError extends Schema.TaggedError<CliUsageError>()("CliUsageError", {
  message: Schema.String,
}) {}

export class CliConfigError extends Schema.TaggedError<CliConfigError>()("CliConfigError", {
  message: Schema.String,
}) {}

export class CliAuthError extends Schema.TaggedError<CliAuthError>()("CliAuthError", {
  message: Schema.String,
  code: Schema.optional(Schema.NullOr(Schema.String)),
}) {}

export class CliConnectionError extends Schema.TaggedError<CliConnectionError>()("CliConnectionError", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  code: Schema.optional(Schema.NullOr(Schema.String)),
}) {}

export class CliProtocolError extends Schema.TaggedError<CliProtocolError>()("CliProtocolError", {
  message: Schema.String,
  code: Schema.optional(Schema.NullOr(Schema.String)),
}) {}

export type CliDomainError = CliUsageError | CliConfigError | CliAuthError | CliConnectionError | CliProtocolError;

function extractRawMessage(error: unknown): string {
  if (
    error instanceof CliUsageError ||
    error instanceof CliConfigError ||
    error instanceof CliAuthError ||
    error instanceof CliConnectionError ||
    error instanceof CliProtocolError
  ) {
    return error.message;
  }
  if (error instanceof Error) {
    if ("cause" in error && error.cause instanceof Error && error.message === "An error occurred") {
      return error.cause.message;
    }
    return error.message;
  }
  return String(error);
}

export function formatCliError(error: unknown, localeHint?: string): string {
  const raw = extractRawMessage(error);
  const systemLocale = localeHint ?? process.env.OPENBOT_LANG ?? Intl.DateTimeFormat().resolvedOptions().locale;
  const locale = resolveLocale("system", systemLocale);
  const localized = localizeSourceText(raw, locale);
  const redacted = redactSecrets(localized);
  return sanitizeTerminalText(redacted, false);
}
