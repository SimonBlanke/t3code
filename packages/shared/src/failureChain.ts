const MAX_LINKS = 6;

/**
 * Names, messages and codes along a chain of causes, outermost first, for a report a person can
 * read. It never includes other fields, which can hold requests, headers or credentials.
 */
export function describeFailureChain(cause: unknown): string {
  const links: string[] = [];
  let current = cause;
  for (let depth = 0; current != null && depth < MAX_LINKS; depth++) {
    if (typeof current !== "object") {
      links.push(String(current));
      break;
    }
    const {
      _tag,
      name,
      message,
      reason,
      code,
      errors,
      cause: next,
    } = current as Record<string, unknown>;
    const text = [_tag ?? name, message || reason]
      .filter((part) => typeof part === "string" && part !== "")
      .join(": ");
    const link = typeof code === "string" && !text.includes(code) ? `${text} (${code})` : text;
    if (link && links.at(-1) !== link) links.push(link);
    // Connection failures of several addresses arrive as a list.
    current =
      next ?? (Array.isArray(errors) ? errors[0] : typeof reason === "object" ? reason : null);
  }
  return links.join(" ← ") || "unknown";
}
