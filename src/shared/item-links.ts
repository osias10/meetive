/**
 * Rules for links between minutes items (topic membership and derived-from),
 * shared by result validation, the store and the flow diagram. Keep aligned with
 * meeting_server.contracts.resolve_links.
 */
import type { ItemKind } from "./contracts.ts";

export const MAX_DERIVED_LINKS = 3;

/** Which kinds an item of a given kind may be derived from (flow: 질문/제안 → 결정/보류 → 할 일). */
export const DERIVABLE_FROM: Record<ItemKind, readonly ItemKind[]> = {
  topic: [],
  question: [],
  proposal: ["question", "proposal"],
  hold: ["question", "proposal"],
  decision: ["proposal", "question", "hold", "decision"],
  action: ["decision", "proposal"],
};

export function canDeriveFrom(target: ItemKind, source: ItemKind): boolean {
  return Object.hasOwn(DERIVABLE_FROM, target)
    ? DERIVABLE_FROM[target].includes(source)
    : false;
}

/** True when `to` is reachable from `from` along derived-from edges (or from === to). */
export function reaches(
  graph: ReadonlyMap<string, readonly string[]>,
  from: string,
  to: string,
): boolean {
  const stack = [from];
  const seen = new Set<string>();
  while (stack.length) {
    const node = stack.pop()!;
    if (node === to) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const next of graph.get(node) ?? []) stack.push(next);
  }
  return false;
}

/** Defensive read of a stored/imported derived-from list. */
export function derivedIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}
