import { KINDS, type GNode, type GEdge, type GAnnotation } from "./graph";
import { finalize } from "./graphMerge";
import type { AiMsg } from "./store";

function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid CryptoTracker case");
}

const string = (v: unknown): v is string => typeof v === "string";
const validId = (v: unknown): v is string =>
  string(v) && !!v.trim() && !(v in Object.prototype);

function checkTransfer(t: GNode | NonNullable<GNode["members"]>[number]) {
  for (const v of [t.hash, t.coin, t.net, t.source]) check(v == null || string(v));
  for (const v of [t.amount, t.timestamp, t.x, t.y, t.fetchedAt]) check(v == null || Number.isFinite(v));
  check(t.explorerUrl == null || (string(t.explorerUrl) && /^https?:\/\//i.test(t.explorerUrl)));
}

function checkEdge(e: GEdge) {
  check(validId(e.id) && validId(e.source) && validId(e.target) && string(e.type));
}

function checkNode(n: GNode) {
  check(validId(n.id) && KINDS.includes(n.kind) && string(n.label) && string(n.color));
  checkTransfer(n);
  for (const v of [n.address, n.uid, n.exchange, n.ip, n.entityName, n.bridge, n.tag, n.note, n.chainName, n.chainId])
    check(v == null || string(v));
  check(!n.aggregated || n.members?.length);
  if (n.nets != null) check(Array.isArray(n.nets) && n.nets.every(string));
  if (n.members != null) {
    check(Array.isArray(n.members));
    for (const m of n.members) { check(string(m.hash)); checkTransfer(m); }
  }
  if (n.mergedFrom != null) {
    check(Array.isArray(n.mergedFrom));
    n.mergedFrom.forEach(checkNode);
  }
  if (n.mergedEdges != null) {
    check(Array.isArray(n.mergedEdges));
    n.mergedEdges.forEach(checkEdge);
  }
}

export function parseCaseJson(text: string) {
  const data = JSON.parse(text.replace(/^\uFEFF/, ""), (key, value) => {
    check(key !== "__proto__" && key !== "constructor" && key !== "prototype");
    return value;
  });
  check(data.meta?.tool === "CryptoTracker" && string(data.meta.name));
  const { nodes, edges, annotations = [] }: { nodes: GNode[], edges: GEdge[], annotations?: GAnnotation[] } = data.graph;
  check(Array.isArray(nodes) && Array.isArray(edges) && Array.isArray(annotations));
  const ids = new Set<string>();
  for (const n of nodes) {
    checkNode(n);
    check(!ids.has(n.id));
    ids.add(n.id);
  }
  const elementIds = new Set(ids);
  for (const e of edges) {
    checkEdge(e);
    check(!elementIds.has(e.id) && ids.has(e.source) && ids.has(e.target));
    elementIds.add(e.id);
  }
  for (const a of annotations) {
    check(validId(a.id) && string(a.text) && ["note", "suspect"].includes(a.kind));
    check(Array.isArray(a.nodeIds) && a.nodeIds.length && a.nodeIds.every(id => ids.has(id)));
    check(Number.isFinite(a.createdAt) && Number.isFinite(a.updatedAt));
  }
  const chats: Record<string, AiMsg[]> = {};
  for (const id of ids) {
    const messages: AiMsg[] | undefined = data.ai?.[id];
    if (messages == null) continue;
    check(Array.isArray(messages));
    for (const m of messages) {
      check(["user", "assistant"].includes(m.role) && string(m.text));
      if (m.signals != null) check(Array.isArray(m.signals) && m.signals.every(s =>
        string(s.id) && string(s.label) && ["info", "warn", "high"].includes(s.severity)));
    }
    chats[id] = messages;
  }
  return { name: data.meta.name as string, graph: finalize(nodes, edges, [], annotations), chats };
}
