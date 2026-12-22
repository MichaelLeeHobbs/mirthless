/**
 * The fields the logging standard names. Never throws: a value whose getters
 * or Proxy traps throw falls back to its string form.
 */
export function errorInfo(err: unknown): Readonly<Record<string, unknown>> {
  try {
    const fields = readErrorFields(err);
    if (fields !== null) { return fields; }
  } catch {
    // A getter or Proxy trap threw: fall through to the string form.
  }
  try {
    return { errMsg: String(err) };
  } catch {
    return { errMsg: 'Unprintable error value' };
  }
}

/** How far `statementOf` follows `cause`: a chain may be a loop. */
const MAX_CAUSES = 8;

/** The `statement` of the error or of the nearest cause that has one: the server keeps the SQL that failed there, out of the message (D-462). */
function statementOf(err: unknown): string | null {
  let current = err;
  try {
    for (let depth = 0; depth < MAX_CAUSES && typeof current === 'object' && current !== null; depth += 1) {
      const { statement, cause } = current as { statement?: unknown; cause?: unknown };
      if (typeof statement === 'string') { return statement; }
      current = cause;
    }
  } catch {
    // A getter threw: the error's own text is still worth logging.
  }
  return null;
}

/** Only strings go in, so JSON logging can't run a hostile `toJSON`. May throw. */
function readErrorFields(err: unknown): Readonly<Record<string, unknown>> | null {
  if (typeof err !== 'object' || err === null) { return null; }
  const { message, name, stack } = err as { message?: unknown; name?: unknown; stack?: unknown };
  if (typeof message !== 'string') { return null; }
  const statement = statementOf(err);
  return {
    errMsg: message,
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof stack === 'string' ? { stack } : {}),
    ...(statement === null ? {} : { statement }),
  };
}
