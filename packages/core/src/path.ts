function pathSegments(path: string): string[] {
  const segments: string[] = [];
  let index = 0;
  while (index < path.length) {
    if (path[index] === ".") { index += 1; continue; }
    if (path[index] === "[") {
      index += 1;
      const quote = path[index];
      if (quote === '"' || quote === "'") {
        index += 1;
        let segment = "";
        while (index < path.length && path[index] !== quote) {
          if (path[index] === "\\" && index + 1 < path.length) index += 1;
          segment += path[index];
          index += 1;
        }
        if (path[index] === quote) index += 1;
        if (path[index] === "]") index += 1;
        segments.push(segment);
        continue;
      }
      let segment = "";
      while (index < path.length && path[index] !== "]") {
        segment += path[index];
        index += 1;
      }
      if (path[index] === "]") index += 1;
      segments.push(segment);
      continue;
    }
    let segment = "";
    while (index < path.length && path[index] !== "." && path[index] !== "[") {
      segment += path[index];
      index += 1;
    }
    if (segment) segments.push(segment);
  }
  return segments;
}

export function getPath(value: unknown, path: string): unknown {
  if (!path) return value;
  let current: unknown = value;
  for (const segment of pathSegments(path)) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
    } else if (typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  const aKeys = Object.keys(a as Record<string, unknown>).sort();
  const bKeys = Object.keys(b as Record<string, unknown>).sort();
  if (aKeys.length !== bKeys.length || aKeys.some((key, index) => key !== bKeys[index])) return false;
  return aKeys.every((key) => deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value);
}

export function jsonEvidence(value: unknown): import("@kasitek/evals-contracts").JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as import("@kasitek/evals-contracts").JsonValue;
}
