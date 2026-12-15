import { tr, getLang, setLang, useLang, type Lang } from "./lib/i18n";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import Auth from "./components/Auth";
import ManualAdd from "./components/ManualAdd";
import SidePanel from "./components/SidePanel";
import PromptModal from "./components/PromptModal";
// Code-split the heavy / on-demand pieces so the initial bundle stays small:
// GraphView pulls in Cytoscape, DataLoader pulls in xlsx, and Admin/Orbiter are
// rarely opened. They load on first use behind a Suspense fallback.
const GraphView = lazy(() => import("./components/GraphView"));
const DataLoader = lazy(() => import("./components/DataLoader"));
const OrbiterImport = lazy(() => import("./components/OrbiterImport"));
const AdminPage = lazy(() => import("./components/AdminPage"));
import ConfirmModal from "./components/ConfirmModal";
import Modal from "./components/Modal";
import FeedbackModal from "./components/FeedbackModal";
import Resizer from "./components/Resizer";
import Toolbar from "./components/Toolbar";
import { store, type AiMsg, type NodeNetCache, type ProjectMeta, type User } from "./lib/store";
import { collapseTransactions, deleteAnnotation, emptyGraph, expandTransactions, finalize, hasAggregated, mergeEntities, mergeGraphs, normalizeGraph, removeNodesCascadeTx, unmergeEntity, upsertAnnotation } from "./lib/graphMerge";
import { walletLabel, type BuiltGraph, type GAnnotation, type GEdge, type GNode } from "./lib/graph";
import { supportedNetwork, addressUrl, networkColor, type Network } from "./lib/explorers";
import { applyTheme, getStoredTheme, type Theme } from "./lib/theme";
import { exportCaseJson, exportCasePng, openCaseReport } from "./lib/caseExport";
import { parseCaseJson } from "./lib/caseImport";

type PromptCfg = {
  title: string; label?: string; defaultValue?: string; confirmText?: string;
  onSubmit: (v: string) => void;
};
type ConfirmCfg = {
  title?: string; message: string; confirmText?: string; danger?: boolean;
  onConfirm: () => void;
};

// Graph copy for persistence (autosave / draft): drop the derived `linked` pairs
// — they can be sizable and are recomputed by finalize() on load, so there's no
// need to store or transmit them.
const slimGraph = (g: BuiltGraph): BuiltGraph => ({ ...g, linked: [] });

// Debounce before an autosave PUT, also reused as the retry delay.
const AUTOSAVE_MS = 1500;

// Cached explorer data: nodeId → network → { transfers, diag, balance }.
type TxCacheMap = Record<string, Record<string, NodeNetCache>>;

// User-chosen side panel widths. `null` = follow the fluid clamp() in styles.css,
// which is what an untouched (or double-click reset) panel does.
type PanelW = { left: number | null; right: number | null };
const PANELW_KEY = "ct_panel_w";

function readPanelW(): PanelW {
  try {
    const d = JSON.parse(localStorage.getItem(PANELW_KEY) ?? "{}");
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return { left: num(d.left), right: num(d.right) };
  } catch { return { left: null, right: null }; }
}

// Only pinned sides emit a custom property, so an unset side inherits the clamp.
function panelWidthVars(w: PanelW): React.CSSProperties {
  const s: Record<string, string> = {};
  if (w.left !== null) s["--sidebar-w"] = `${w.left}px`;
  if (w.right !== null) s["--sidepanel-w"] = `${w.right}px`;
  return s as React.CSSProperties;
}

export default function App() {
  useLang(); // re-render the tree when the language changes
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);

  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [graph, setGraph] = useState<BuiltGraph>(emptyGraph());
  const [dirty, setDirty] = useState(false);

  // Autosave bookkeeping — see the autosave effect below for why these are refs.
  // `latest` is re-read at request time so a save never sends a stale closure.
  const latest = useRef({ name, graph, currentId });
  useEffect(() => { latest.current = { name, graph, currentId }; });
  const pendingRef = useRef(false); // unsaved work exists
  const savingRef = useRef(false);  // a PUT is in flight
  const retryRef = useRef<ReturnType<typeof setTimeout>>();

  // Every mutation goes through these instead of setDirty(…) so the saver's
  // queue flag can't drift out of sync with the UI flag.
  function markDirty() { pendingRef.current = true; setDirty(true); }
  function markSaved() { pendingRef.current = false; clearTimeout(retryRef.current); setDirty(false); }

  // Undo/redo stacks of graph snapshots (structural mutations only).
  const [past, setPast] = useState<BuiltGraph[]>([]);
  const [future, setFuture] = useState<BuiltGraph[]>([]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  // Per-node AI conversations, keyed by node id, persisted to localStorage so
  // the user can return to any node's chat at any time.
  const [chats, setChats] = useState<Record<string, AiMsg[]>>({});
  // Cached explorer data per node → network (transfers + balance), persisted so
  // the side panel never re-fetches a node it has already loaded. Kept until the
  // node is removed or the user logs out.
  const [txCache, setTxCache] = useState<TxCacheMap>({});
  const [prompt, setPrompt] = useState<PromptCfg | null>(null);
  const [confirm, setConfirm] = useState<ConfirmCfg | null>(null);
  // Transactions are shown aggregated by default; the ⇉ toolbar button toggles.
  const [collapsed, setCollapsed] = useState(true);
  const [unsaved, setUnsaved] = useState<{ proceed: () => void } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [orbiterOpen, setOrbiterOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [layoutKey, setLayoutKey] = useState(0);
  const [structureKey, setStructureKey] = useState(0);
  // Canvas multi-select mode: pick several nodes for a bulk action (merge into
  // an entity, or mass delete). null = normal (tap opens the node panel).
  const [selectMode, setSelectMode] = useState<"merge" | "delete" | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [theme, setTheme] = useState<Theme>(getStoredTheme());
  const [sidebarOpen, setSidebarOpen] = useState(false); // left panel collapsed by default
  const [adminOpen, setAdminOpen] = useState(false);
  const [panelW, setPanelW] = useState<PanelW>(readPanelW);

  function setPanelWidth(side: keyof PanelW, w: number | null) {
    setPanelW((p) => {
      const next = { ...p, [side]: w };
      try { localStorage.setItem(PANELW_KEY, JSON.stringify(next)); } catch { /* quota — skip */ }
      return next;
    });
  }

  const selectedNode = useMemo(
    () => (selectedId ? graph.nodes.find((n) => n.id === selectedId) ?? null : null),
    [selectedId, graph.nodes]
  );

  // Track which wallet IDs we've already initiated label fetches for so we
  // never double-fetch within a session, even when graph state re-renders.
  const fetchingIds = useRef(new Set<string>());

  const nodeKey = useMemo(
    () => graph.nodes.map((n) => n.id).sort().join(","),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [graph.nodes.length, graph.nodes.map((n) => n.id).join("|")]
  );

  // Auto-fetch entity labels for newly added wallet nodes.
  useEffect(() => {
    if (!user) return;
    const candidates = graph.nodes.filter(
      (n) =>
        n.kind === "Wallet" &&
        n.address &&
        n.net &&
        supportedNetwork(n.net) &&
        !n.entityName &&
        !fetchingIds.current.has(n.id)
    );
    if (!candidates.length) return;
    // A few at a time, not all at once: explorers rate-limit bursts (TronScan
    // answers a wide fan-out with HTTP 429), and a throttled lookup comes back
    // without the tag. A failed request is un-marked so a later change retries it.
    // Claim them now — every graph change re-runs this effect, and the batch it
    // started keeps running (labelNode is a functional update, so a label that
    // lands later still applies cleanly).
    for (const n of candidates) fetchingIds.current.add(n.id);
    void (async () => {
      const CONC = 4;
      for (let i = 0; i < candidates.length; i += CONC) {
        await Promise.all(candidates.slice(i, i + CONC).map(async (n) => {
          try {
            const { label, bridge } = await store.addressLabel(n.net!, n.address!);
            if (label) labelNode(n.id, label, bridge);
          } catch {
            fetchingIds.current.delete(n.id); // transport failure — let a later run retry
          }
        }));
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeKey, user]);

  // OKX tags arrive later: a team member's browser (userscript) collects them
  // from the queue the lookups above fill. Poll the shared registry so an open
  // graph picks them up — OKX/human labels replace whatever the node showed.
  const graphRef = useRef(graph);
  graphRef.current = graph;
  useEffect(() => {
    if (!user) return;
    const tick = async () => {
      const wallets = graphRef.current.nodes.filter((n) => n.kind === "Wallet" && n.address && !n.bridge);
      if (!wallets.length) return;
      try {
        const found = await store.lookupLabels(wallets.map((n) => n.address!));
        for (const n of wallets) {
          const hit = found[n.address!];
          if (hit && (hit.source === "okx" || hit.source === "manual") && hit.label !== n.entityName) labelNode(n.id, hit.label);
        }
      } catch { /* next tick */ }
    };
    const t = setInterval(tick, 45_000);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  const DRAFT_KEY = "ct_draft";
  const CHATS_KEY = "ct_chats";

  // Load persisted per-node chats once, and persist them on every change.
  useEffect(() => {
    try { const raw = localStorage.getItem(CHATS_KEY); if (raw) setChats(JSON.parse(raw)); } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    try { localStorage.setItem(CHATS_KEY, JSON.stringify(chats)); } catch { /* quota — skip */ }
  }, [chats]);

  function setNodeChat(id: string, msgs: AiMsg[]) {
    setChats((c) => ({ ...c, [id]: msgs }));
  }

  // Merge cached explorer data for one node+network (called by the side panel
  // after it fetches transfers/balance).
  function cacheNet(nodeId: string, net: string, patch: NodeNetCache) {
    setTxCache((c) => ({ ...c, [nodeId]: { ...c[nodeId], [net]: { ...c[nodeId]?.[net], ...patch } } }));
  }

  // On a 401 mid-session, drop to the login screen but keep the working graph
  // in memory (and the localStorage draft) so nothing is lost on re-login.
  useEffect(() => {
    store.setOnUnauthorized(() => { setUser(null); flash(tr("Войдите снова, чтобы сохранить")); });
  }, []);

  // tracks whether a graph is currently in memory (for in-session re-login)
  const hasGraph = useRef(false);
  useEffect(() => { hasGraph.current = graph.nodes.length > 0; }, [graph]);

  // GraphView registers a whole-graph PNG snapshotter here (for the case export).
  const pngRef = useRef<(() => string) | null>(null);
  const caseFile = useRef<HTMLInputElement>(null);

  async function importCase(file: File) {
    try {
      const imported = parseCaseJson(await file.text());
      requestNav(() => {
        newProject();
        exitSelect();
        setName(imported.name);
        setGraph(imported.graph);
        setCollapsed(hasAggregated(imported.graph));
        setChats(previous => {
          const next = { ...previous };
          for (const [id, messages] of Object.entries(imported.chats)) {
            const existing = previous[id] ?? [];
            const seen = new Set(existing.map(m => JSON.stringify(m)));
            next[id] = [...existing, ...messages.filter(m => !seen.has(JSON.stringify(m)))];
          }
          return next;
        });
        markDirty();
        flash(tr("Дело импортировано из JSON"));
      });
    } catch {
      flash(tr("Не удалось открыть файл. Выберите JSON дела из CryptoTracker."));
    }
  }

  // ── Case export (feature #2, part 3) ───────────────────────────────────────
  // The data-source list (with timestamps) is best-effort; a failure doesn't
  // block the export.
  async function fetchSources() {
    try { return (await store.sourceHealth()).sources; } catch { return []; }
  }
  async function exportJson() {
    exportCaseJson(name, graph, { sources: await fetchSources(), chats });
    store.logUsage("Экспорт дела (JSON)");
  }
  function exportPng() {
    const url = pngRef.current?.();
    if (!url) { flash(tr("Граф пуст — нечего экспортировать")); return; }
    exportCasePng(name, url);
    store.logUsage("Экспорт дела (PNG)");
  }
  async function exportReport() {
    const png = pngRef.current?.() ?? null;
    const ok = openCaseReport(name, graph, png, { sources: await fetchSources(), chats });
    if (!ok) flash(tr("Разрешите всплывающие окна, чтобы сформировать отчёт"));
    else store.logUsage("Экспорт дела (отчёт)");
  }

  useEffect(() => {
    if (!store.isAuthed()) { setReady(true); return; }
    // Capture the draft NOW, before setUser triggers the save-effect that
    // would overwrite localStorage with the (still empty) initial graph.
    const draft = parseDraft(localStorage.getItem(DRAFT_KEY));
    store.me()
      .then(async (u) => { setUser(u); await loadProjects(); applyDraft(draft); })
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);

  type Draft = { graph: BuiltGraph; currentId: string | null; name: string };

  function parseDraft(raw: string | null): Draft | null {
    try {
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (!d.graph?.nodes?.length) return null;
      return {
        graph: normalizeGraph(finalize(d.graph.nodes, d.graph.edges ?? [], d.graph.warnings ?? [], d.graph.annotations ?? [])),
        currentId: d.currentId ?? null,
        name: d.name ?? "",
      };
    } catch { return null; }
  }

  function applyDraft(d: Draft | null) {
    if (!d) return;
    setGraph(applyView(d.graph));
    setCurrentId(d.currentId);
    setName(d.name);
    // A draft of an unsaved case still needs saving; one restored for an open
    // project matches what's already in the DB.
    if (d.currentId) markSaved(); else markDirty();
  }

  // Called after login/registration (initial and after a mid-session 401).
  function afterAuth(u: User) {
    const draft = parseDraft(localStorage.getItem(DRAFT_KEY));
    setUser(u);
    // login/register don't carry the effective role — refresh it from /me.
    store.me().then(setUser).catch(() => {});
    loadProjects();
    if (!hasGraph.current) applyDraft(draft); // keep in-memory work on re-login
  }

  // Persist a draft of the working graph on every change.
  useEffect(() => {
    if (!user) return;
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ currentId, name, graph: slimGraph(graph) }));
    } catch { /* quota exceeded on very large graphs — skip */ }
  }, [user, currentId, name, graph]);

  // Autosave an OPEN project to the DB shortly after changes.
  //
  // The saver deliberately keeps its state in refs rather than in `dirty`: a slow
  // PUT (Vercel cold start) used to outlive the debounce, and the response's
  // setDirty(false) then cancelled the timer for edits made while it was in
  // flight — silently dropping them. `pendingRef` survives that, so nothing is
  // lost regardless of latency. `dirty` stays purely UI state (toolbar marker +
  // unsaved-changes guard).
  useEffect(() => {
    if (!currentId || !dirty) return;
    const t = setTimeout(() => { void flushSave(); }, AUTOSAVE_MS);
    return () => clearTimeout(t);
  }, [graph, name, currentId, dirty]);

  // Flush before the tab goes away, so work isn't stuck in the debounce window.
  // (The localStorage draft is the backstop for a hard close.)
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") void flushSave(); };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, []);

  async function flushSave() {
    const { currentId: id, name: nm, graph: g } = latest.current;
    if (!id || !pendingRef.current || savingRef.current) return;
    // Clear BEFORE the request: anything that changes while it's in flight
    // re-sets the flag and gets picked up by the retry below.
    pendingRef.current = false;
    savingRef.current = true;
    try {
      await store.updateProject(id, { name: nm, graph: slimGraph(g) });
      if (!pendingRef.current) setDirty(false);
      await loadProjects();
    } catch (e: any) {
      pendingRef.current = true; // keep the work queued for the retry
      setDirty(true);
      flash(tr("Не удалось сохранить: {reason}", { reason: e?.message ?? tr("ошибка сети") }));
    } finally {
      savingRef.current = false;
      if (pendingRef.current) {
        clearTimeout(retryRef.current);
        retryRef.current = setTimeout(() => { void flushSave(); }, AUTOSAVE_MS);
      }
    }
  }

  // Keyboard: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z (or Ctrl+Y) redo, Esc closes the
  // side panel (it overlays the canvas on narrow screens, so it needs a fast way
  // out) — but only when no modal is up, since Modal closes itself on Esc too.
  const modalOpen = !!prompt || !!confirm || !!unsaved || importOpen || orbiterOpen || feedbackOpen;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tgt = e.target as HTMLElement;
      if (tgt && /^(INPUT|TEXTAREA|SELECT)$/.test(tgt.tagName)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.shiftKey ? redo() : undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault(); redo();
      } else if (e.key === "Escape" && !modalOpen) {
        setSelectedId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, past, future, modalOpen]);

  async function loadProjects() { setProjects(await store.listProjects()); }

  // ── history-aware mutations ────────────────────────────────────────────────
  function commit(next: BuiltGraph) {
    setPast((p) => [...p, graph].slice(-50));
    setFuture([]);
    setGraph(next);
    markDirty();
  }
  // Bring a graph into the current view. In the aggregated (default) view we
  // re-fold from scratch — expand any existing aggregates first so a new transfer
  // MERGES into its group's circle instead of hanging beside it as a lone tx.
  // Skip the expand pass when there's nothing aggregated yet (cheap short-circuit).
  function applyView(g: BuiltGraph): BuiltGraph {
    if (!collapsed) return g;
    return collapseTransactions(hasAggregated(g) ? expandTransactions(g) : g);
  }
  // Adding a subgraph: fold repeated transfers automatically while in the default
  // aggregated view, so new transactions come in already collapsed + merged.
  function applyGraph(g: BuiltGraph) { commit(applyView(g)); }

  function undo() {
    if (!past.length) return;
    setFuture((f) => [graph, ...f]);
    setGraph(past[past.length - 1]);
    setPast((p) => p.slice(0, -1));
    markDirty();
  }
  function redo() {
    if (!future.length) return;
    setPast((p) => [...p, graph]);
    setGraph(future[0]);
    setFuture((f) => f.slice(1));
    markDirty();
  }
  function resetHistory() { setPast([]); setFuture([]); }

  function newProject() {
    fetchingIds.current = new Set();
    setCurrentId(null); setName(""); setGraph(emptyGraph());
    setTxCache({});
    resetHistory(); setSelectedId(null); setFocusId(null); markSaved();
  }

  async function openProject(id: string) {
    fetchingIds.current = new Set();
    const p = await store.getProject(id);
    setCurrentId(p.id); setName(p.name);
    { const loaded = normalizeGraph(finalize(p.graph.nodes ?? [], p.graph.edges ?? [], p.graph.warnings ?? [], p.graph.annotations ?? [])); setGraph(applyView(loaded)); }
    setTxCache({}); // session cache; transfers come from the shared store on demand
    resetHistory(); setSelectedId(null); setFocusId(null); markSaved();
  }

  function saveProject() {
    if (currentId) {
      store.updateProject(currentId, { name, graph: slimGraph(graph) })
        .then(() => { markSaved(); return loadProjects(); })
        .then(() => flash(tr("Сохранено"))).catch((e) => flash(e.message));
      return;
    }
    setPrompt({
      title: tr("Сохранить расследование"), label: tr("Название"),
      defaultValue: name || tr("Новое дело"), confirmText: tr("Сохранить"),
      onSubmit: (nm) => {
        store.createProject(nm, slimGraph(graph))
          .then((meta) => { setCurrentId(meta.id); setName(meta.name); markSaved(); return loadProjects(); })
          .then(() => flash(tr("Сохранено"))).catch((e) => flash(e.message));
      },
    });
  }

  function rename() {
    setPrompt({
      title: tr("Переименовать"), label: tr("Название"), defaultValue: name, confirmText: tr("Сохранить"),
      onSubmit: (nm) => {
        setName(nm);
        if (currentId) store.updateProject(currentId, { name: nm }).then(loadProjects);
      },
    });
  }

  function deleteProject() {
    if (!currentId) return;
    setConfirm({
      title: tr("Удалить дело"), message: tr("Удалить «{name}»? Действие необратимо.", { name }),
      confirmText: tr("Удалить"), danger: true,
      onConfirm: () => {
        store.deleteProject(currentId).then(() => { newProject(); return loadProjects(); });
      },
    });
  }

  function flash(t: string) { setMsg(t); setTimeout(() => setMsg(null), 2500); }

  // Toolbar editable title.
  function editTitle(nm: string) { setName(nm); markDirty(); }

  // Label/network/position changes are enrichment/layout — not undoable, applied
  // with a functional update so async auto-label callbacks never go stale.
  function labelNode(id: string, entityName: string, bridge?: string) {
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.map((n) => {
        if (n.id !== id || !n.address) return n;
        const nets = n.nets ?? (n.net && n.net !== "UNKNOWN" ? [n.net] : []);
        return { ...n, entityName, bridge: bridge ?? n.bridge, label: walletLabel(n.address, nets, n.net, entityName) };
      }),
    }));
    markDirty();
  }

  function setNetNode(id: string, net: Network) {
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.map((n) => {
        if (n.id !== id || !n.address) return n;
        const nets = [...new Set([...(n.nets ?? []), ...(net !== "UNKNOWN" ? [net] : [])])];
        return {
          ...n, net, nets, color: networkColor(net),
          explorerUrl: addressUrl(net, n.address),
          label: walletLabel(n.address, nets, net, n.entityName),
        };
      }),
    }));
    markDirty();
  }

  // Generic non-undoable node patch (e.g. backfilling a Tx timestamp on demand).
  function patchNode(id: string, patch: Partial<GNode>) {
    setGraph((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }));
    markDirty();
  }

  function savePositions(pos: Record<string, { x: number; y: number }>) {
    setGraph((g) => ({
      ...g,
      nodes: g.nodes.map((n) => {
        const p = pos[n.id];
        return p ? { ...n, x: p.x, y: p.y } : n;
      }),
    }));
    markDirty();
  }

  // Delete node(s) plus the transactions attached to them (undoable), and drop
  // the session caches/chats of everything that was removed. Closes the panel if
  // its node is gone.
  function applyDelete(ids: string[]) {
    const next = removeNodesCascadeTx(graph, new Set(ids));
    const keep = new Set(next.nodes.map((n) => n.id));
    const gone = graph.nodes.filter((n) => !keep.has(n.id)).map((n) => n.id);
    commit(next);
    setTxCache((c) => { const m = { ...c }; for (const g of gone) delete m[g]; return m; });
    setChats((c) => { const m = { ...c }; for (const g of gone) delete m[g]; return m; });
    if (selectedId && !keep.has(selectedId)) setSelectedId(null);
  }

  function removeNode(id: string) { applyDelete([id]); }

  // Case notes (Phase 4): add/edit or remove an investigator note tied to
  // a node (persisted in the graph → autosaved, undoable).
  function saveAnnotation(ann: GAnnotation) { commit(upsertAnnotation(graph, ann)); }
  function removeAnnotation(id: string) { commit(deleteAnnotation(graph, id)); }

  // Fold/unfold multiple transfers between the same two addresses into one Tx
  // circle (undoable). Also flips the default view mode so later additions follow
  // suit. Closes the panel if the selected Tx node was folded/unfolded away.
  function toggleCollapseTx() {
    const expand = collapsed;
    const next = expand ? expandTransactions(graph) : collapseTransactions(graph);
    setCollapsed(!expand);
    if (next !== graph) {
      commit(next);
      if (selectedId && !next.nodes.some((n) => n.id === selectedId)) setSelectedId(null);
    } else if (!expand) {
      flash(tr("Нет повторяющихся переводов между одними и теми же адресами"));
    }
  }

  // Force (physics) re-layout wipes the current node positions, so confirm first.
  function requestForceLayout() {
    setConfirm({
      title: tr("Силовая раскладка"),
      message: tr("Пересобрать граф силовым алгоритмом? Текущие позиции узлов будут перезаписаны."),
      confirmText: tr("Пересобрать"),
      onConfirm: () => setLayoutKey((k) => k + 1),
    });
  }

  // Run a navigation (new/open) but offer to save first if there are unsaved changes.
  function requestNav(fn: () => void) {
    if (dirty && graph.nodes.length > 0) setUnsaved({ proceed: fn });
    else fn();
  }

  function saveThen(proceed: () => void) {
    setUnsaved(null);
    if (currentId) {
      store.updateProject(currentId, { name, graph: slimGraph(graph) })
        .then(() => { markSaved(); return loadProjects(); })
        .then(() => proceed())
        .catch((e) => flash(e.message));
    } else {
      setPrompt({
        title: tr("Сохранить расследование"), label: tr("Название"),
        defaultValue: name || tr("Новое дело"), confirmText: tr("Сохранить"),
        onSubmit: (nm) => {
          store.createProject(nm, slimGraph(graph))
            .then(() => loadProjects())
            .then(() => proceed())
            .catch((e) => flash(e.message));
        },
      });
    }
  }

  function handleManualAdd(sub: { nodes: GNode[]; edges: GEdge[] }) {
    const isSoloWallet =
      sub.nodes.length === 1 && sub.edges.length === 0 && sub.nodes[0].kind === "Wallet";
    if (isSoloWallet && graph.nodes.some((n) => n.id === sub.nodes[0].id)) {
      flash(tr("Адрес уже добавлен на холст"));
      return;
    }
    applyGraph(mergeGraphs(graph, finalize(sub.nodes, sub.edges)));
  }

  function exitSelect() { setSelectMode(null); setSelection([]); }
  function toggleSelectMode(mode: "merge" | "delete") {
    setSelection([]);
    if (selectMode === mode) { setSelectMode(null); return; }
    if (selectMode !== null) {
      // Switching modes: drop to null first so the canvas clears its highlights,
      // then enter the new mode on the next tick.
      setSelectMode(null);
      setTimeout(() => setSelectMode(mode), 0);
    } else {
      setSelectMode(mode);
    }
  }

  function confirmMerge() {
    const ids = selection;
    if (ids.length < 2) { flash(tr("Выберите минимум 2 узла")); return; }
    setPrompt({
      title: tr("Объединить в сущность"),
      label: tr("Название (необязательно)"),
      confirmText: tr("Объединить"),
      onSubmit: (name) => { applyGraph(mergeEntities(graph, ids, name)); exitSelect(); store.logUsage("Слияние сущностей"); },
    });
  }

  function confirmDelete() {
    const ids = selection;
    if (!ids.length) { flash(tr("Выберите узлы для удаления")); return; }
    setConfirm({
      title: tr("Удалить узлы"),
      message: tr("Удалить выбранные узлы ({n}) и все их связи? Можно отменить (Ctrl+Z).", { n: ids.length }),
      confirmText: tr("Удалить ({n})", { n: ids.length }), danger: true,
      onConfirm: () => {
        applyDelete(ids);
        exitSelect();
        store.logUsage("Массовое удаление узлов");
      },
    });
  }

  function unmergeNode(id: string) {
    applyGraph(unmergeEntity(graph, id));
    setSelectedId(null);
  }

  // Focus a node on the canvas and open its panel (from lists / search / contacts).
  function focus(id: string) {
    if (!graph.nodes.some((n) => n.id === id)) { flash(tr("Узел не найден на графе")); return; }
    setFocusId(id);
    setSelectedId(id);
  }

  function toggleLang() {
    const next: Lang = getLang() === "ru" ? "en" : "ru";
    setLang(next);
  }

  function toggleTheme() {
    const t: Theme = theme === "dark" ? "light" : "dark";
    setTheme(t); applyTheme(t);
  }

  function logout() {
    localStorage.removeItem(DRAFT_KEY);
    localStorage.removeItem(CHATS_KEY);
    setChats({}); setTxCache({});
    store.logout(); setUser(null); newProject(); setProjects([]);
  }

  if (!ready) return <div className="boot">{tr("Загрузка…")}</div>;
  if (!user) return <Auth onAuthed={afterAuth} />;
  if (adminOpen && user.role === "admin") return <Suspense fallback={<div className="empty">{tr("Загрузка…")}</div>}><AdminPage user={user} onClose={() => setAdminOpen(false)} /></Suspense>;

  const has = graph.nodes.length > 0;

  return (
    <div className="app" style={panelWidthVars(panelW)}>
      {sidebarOpen && (
      <aside className="sidebar">
        <div className="userbar">
          <span className="email">{user.email}</span>
          {user.role === "admin" && <button className="link" onClick={() => setAdminOpen(true)}>{tr("⚙ Админ")}</button>}
          <button className="link" onClick={() => setFeedbackOpen(true)} title={tr("Сообщить об ошибке или предложить улучшение")}>{tr("✉ Отзыв")}</button>
          <button className="link" onClick={logout}>{tr("Выйти")}</button>
        </div>

        <div className="projbar">
          <select value={currentId ?? ""}
            onChange={(e) => { const v = e.target.value; requestNav(() => (v ? openProject(v) : newProject())); }}>
            <option value="">{tr("— новое дело —")}</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <div className="projbtns">
            <button onClick={() => requestNav(newProject)}>{tr("Новое")}</button>
            <button className="primary" onClick={saveProject}>{tr("Сохранить")}{dirty ? " •" : ""}</button>
            <button onClick={rename} disabled={!has && !currentId}>{tr("Переим.")}</button>
            <button onClick={deleteProject} disabled={!currentId}>{tr("Удалить")}</button>
          </div>
          {name && <div className="curname">{name}{dirty && <i> {tr("· не сохранено")}</i>}</div>}
        </div>

        {msg && <div className="flash">{msg}</div>}

        <button className="filebtn" style={{ marginTop: 10 }} onClick={() => setImportOpen(true)}>
          {tr("↑ Импорт CSV / XLSX")}
        </button>
        <input hidden ref={caseFile} type="file" accept=".json,application/json"
          onChange={e => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) void importCase(file);
          }} />
        <button className="filebtn" style={{ marginTop: 6 }} onClick={() => caseFile.current?.click()}>
          {tr("↑ Импорт дела (JSON)")}
        </button>
        <button className="filebtn" style={{ marginTop: 6 }} onClick={() => setOrbiterOpen(true)}>
          {tr("⇄ Кроссчейн (мосты)")}
        </button>
        <ManualAdd onAdd={handleManualAdd} />

        {has && (
          <>
            <div className="stats">
              {([["Wallet", tr("кошельки")], ["Tx", tr("переводы")], ["User", tr("аккаунты")], ["IP", tr("IP-адреса")], ["Entity", tr("сущности")]] as const).map(([k, ru]) => (
                <div key={k} className={`stat${graph.counts[k] ? "" : " zero"}`}>
                  <span className="num">{graph.counts[k]}</span>
                  <span className="lbl">{ru}</span>
                </div>
              ))}
            </div>

            {graph.warnings.length > 0 && (
              <details className="warn">
                <summary>{graph.warnings.length} warning(s)</summary>
                <ul>{graph.warnings.slice(0, 20).map((w, i) => <li key={i}>{w}</li>)}</ul>
              </details>
            )}

            {graph.linked.length > 0 && (
              <div className="linked">
                <strong>{tr("Связанные аккаунты (")}{graph.linked.length})</strong>
                <ul>
                  {graph.linked.slice(0, 25).map((l, i) => (
                    <li key={i}>
                      <button className="linkrow" onClick={() => focus(l.a)}>{l.aLabel}</button>
                      <span className="wt">w{l.weight}</span>
                      <button className="linkrow" onClick={() => focus(l.b)}>{l.bLabel}</button>
                      <div className="signals">
                        {l.sharedIps.length > 0 && <span>IP×{l.sharedIps.length}</span>}
                        {l.sharedWallets.length > 0 && <span>wallet×{l.sharedWallets.length}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        <div className="hint">{tr("Клик по узлу открывает панель справа, двойной клик — эксплорер.")}</div>
      </aside>
      )}
      {sidebarOpen && (
        <Resizer side="left" width={panelW.left} min={240} max={640}
          onResize={(w) => setPanelWidth("left", w)} onReset={() => setPanelWidth("left", null)} />
      )}

      <main className="workspace">
        <Toolbar
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          name={name}
          dirty={dirty}
          onEditTitle={editTitle}
          nodes={graph.nodes}
          onFocusNode={focus}
          canUndo={past.length > 0}
          canRedo={future.length > 0}
          onUndo={undo}
          onRedo={redo}
          hasGraph={has}
          onForceLayout={requestForceLayout}
          onStructure={() => setStructureKey((k) => k + 1)}
          mergeMode={selectMode === "merge"}
          onToggleMerge={() => toggleSelectMode("merge")}
          deleteMode={selectMode === "delete"}
          onToggleDelete={() => toggleSelectMode("delete")}
          collapsed={collapsed}
          onToggleCollapse={toggleCollapseTx}
          theme={theme}
          onToggleTheme={toggleTheme}
          lang={getLang()}
          onToggleLang={toggleLang}
          onFeedback={() => setFeedbackOpen(true)}
          onExportJson={exportJson}
          onExportPng={exportPng}
          onExportReport={exportReport}
        />

        <div className="canvas">
          {selectMode === "merge" && (
            <div className="mergebar">
              <span>Кликайте узлы для объединения · выбрано: {selection.length}</span>
              <button className="primary" disabled={selection.length < 2} onClick={confirmMerge}>{tr("Объединить")}</button>
              <button onClick={exitSelect}>{tr("Отмена")}</button>
            </div>
          )}
          {selectMode === "delete" && (
            <div className="mergebar deletebar">
              <span>Кликайте узлы для удаления · выбрано: {selection.length}</span>
              <button className="danger" disabled={!selection.length} onClick={confirmDelete}>{tr("Удалить (")}{selection.length})</button>
              <button onClick={exitSelect}>{tr("Отмена")}</button>
            </div>
          )}
          {!has ? (
            <div className="empty board-empty">
              <h2>{tr("Дело пустое")}</h2>
              <p>{tr("Вставьте адрес кошелька, ссылку на транзакцию или загрузите выгрузку с биржи — граф соберётся сам.")}</p>
              <button className="primary" onClick={() => setSidebarOpen(true)}>{tr("Добавить первый адрес")}</button>
            </div>
          ) : (
            <Suspense fallback={<div className="empty">{tr("Загрузка графа…")}</div>}>
              <GraphView
                graph={graph}
                onSelect={(n) => setSelectedId(n?.id ?? null)}
                selectedId={selectedId}
                focusId={focusId}
                onPositionsSave={savePositions}
                layoutKey={layoutKey}
                structureKey={structureKey}
                mergeMode={selectMode !== null}
                onMergeSelection={setSelection}
                theme={theme}
                pngRef={pngRef}
              />
            </Suspense>
          )}
        </div>
      </main>

      {selectedNode && (
        <>
        <Resizer side="right" width={panelW.right} min={320} max={900}
          onResize={(w) => setPanelWidth("right", w)} onReset={() => setPanelWidth("right", null)} />
        <SidePanel
          isAdmin={user.role === "admin"}
          node={selectedNode}
          graph={graph}
          onClose={() => setSelectedId(null)}
          onAdd={(sub) => applyGraph(mergeGraphs(graph, finalize(sub.nodes, sub.edges)))}
          onRemove={removeNode}
          onSaveAnnotation={saveAnnotation}
          onDeleteAnnotation={removeAnnotation}
          onLabel={labelNode}
          onSetNet={setNetNode}
          onUnmerge={unmergeNode}
          onFocus={focus}
          onPatchNode={patchNode}
          cache={txCache[selectedNode.id] ?? {}}
          onCacheNet={(net, patch) => cacheNet(selectedNode.id, net, patch)}
          chat={chats[selectedNode.id] ?? []}
          onChatChange={(msgs) => setNodeChat(selectedNode.id, msgs)}
        />
        </>
      )}

      {importOpen && (
        <Modal title={tr("Импорт CSV / XLSX")} onClose={() => setImportOpen(false)} width={560}>
          <Suspense fallback={<div className="empty">{tr("Загрузка…")}</div>}>
            <DataLoader onBuild={(g) => { applyGraph(mergeGraphs(graph, g)); setImportOpen(false); store.logUsage("Импорт CSV"); }} />
          </Suspense>
        </Modal>
      )}
      {orbiterOpen && (
        <Modal title={tr("Кроссчейн-переводы (мосты)")} onClose={() => setOrbiterOpen(false)} width={460}>
          <Suspense fallback={<div className="empty">{tr("Загрузка…")}</div>}>
            <OrbiterImport
              onAdd={(sub) => applyGraph(mergeGraphs(graph, finalize(sub.nodes, sub.edges)))}
              onClose={() => setOrbiterOpen(false)}
            />
          </Suspense>
        </Modal>
      )}
      {feedbackOpen && (
        <FeedbackModal projectId={currentId} projectName={name} onClose={() => setFeedbackOpen(false)} />
      )}
      {unsaved && (
        <Modal title={tr("Несохранённые изменения")} onClose={() => setUnsaved(null)}>
          <p className="confirmmsg">{tr("Текущее дело не сохранено. Сохранить перед переключением?")}</p>
          <div className="modalactions">
            <button onClick={() => { const go = unsaved.proceed; setUnsaved(null); go(); }}>
              {tr("Не сохранять")}
            </button>
            <button className="primary" onClick={() => saveThen(unsaved.proceed)}>{tr("Сохранить")}</button>
          </div>
          <button className="link" onClick={() => setUnsaved(null)}>{tr("Отмена")}</button>
        </Modal>
      )}
      {prompt && (
        <PromptModal {...prompt}
          onSubmit={(v) => { prompt.onSubmit(v); setPrompt(null); }}
          onClose={() => setPrompt(null)} />
      )}
      {confirm && (
        <ConfirmModal {...confirm}
          onConfirm={confirm.onConfirm} onClose={() => setConfirm(null)} />
      )}
    </div>
  );
}
