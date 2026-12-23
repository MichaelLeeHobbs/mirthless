/** `err` and the errors inside it (`errors` and `cause`, at any depth), nearest first. */
function* errorsWithin(err: Error): Generator<Error> {
  const seen = new Set<unknown>();
  const pending: unknown[] = [err];
  while (pending.length > 0) {
    const next = pending.shift();
    if (!(next instanceof Error) || seen.has(next)) continue;
    seen.add(next);
    yield next;
    const nested = (next as { errors?: unknown }).errors;
    if (Array.isArray(nested)) pending.push(...(nested as unknown[]));
    if (next.cause !== undefined) pending.push(next.cause);
  }
}

/** The messages of the errors inside `err`, without its own. At most 10. */
export function nestedErrorMessages(err: Error): readonly string[] {
  const reasons: string[] = [];
  for (const inner of errorsWithin(err)) {
    if (reasons.length === 10) break;
    if (inner !== err && inner.message) reasons.push(inner.message);
  }
  return [...new Set(reasons)].filter((r) => r !== err.message);
}

/** Whether `test` holds for `err` or an error inside it. */
export function someNestedError(err: unknown, test: (inner: Error) => boolean): boolean {
  if (!(err instanceof Error)) return false;
  for (const inner of errorsWithin(err)) if (test(inner)) return true;
  return false;
}

/** A host with several addresses fails with an AggregateError, whose own message is empty. */
export function connectFailureText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.message || nestedErrorMessages(err).join('; ');
}
