function scanJsonObjects(text: string): unknown | null {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.slice(start, i + 1)); } catch { break; }
        }
      }
    }
  }
  return null;
}

function extractFromCandidate(text: string): unknown | null {
  // Prefer fenced code blocks so stray `{}` in prose do not mask the real JSON payload.
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(text)) !== null) {
    const inner = match[1].trim();
    if (!inner) continue;
    try {
      const parsed = JSON.parse(inner);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      const scanned = scanJsonObjects(inner);
      if (scanned !== null) return scanned;
    }
  }
  return scanJsonObjects(text.replace(/```(?:json)?/gi, ""));
}

/** Pulls the first parseable JSON object out of model text (tolerates <think> blocks, prose, and ``` fences). Returns null if none. */
export function extractJson(text: string): unknown | null {
  const withoutClosedThink = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const unclosedIdx = withoutClosedThink.search(/<think>/i);
  const stripped = unclosedIdx !== -1 ? withoutClosedThink.slice(0, unclosedIdx) : withoutClosedThink;
  const fromStripped = extractFromCandidate(stripped);
  if (fromStripped !== null) return fromStripped;
  if (stripped !== text) return extractFromCandidate(text);
  return null;
}
