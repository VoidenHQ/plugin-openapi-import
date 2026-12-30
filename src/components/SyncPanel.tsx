import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EndpointNode, OpenAPIDocument } from "../utils/converter";
import { createSyncIO, reloadOpenTabs } from "../sync/appIO";
import { applyPlan, loadPlan, type Loaded, type SyncResult } from "../sync/apply";
import { indexOperations, relativeTo, type SyncItem } from "../sync/plan";

type Props = {
  context: any;
  doc: OpenAPIDocument;
  endpoints: EndpointNode[];
  activeProject: string;
  activeSource: string;
  /** Changes after an import, to look again. */
  version: number;
};

const GROUPS: Array<{ kind: SyncItem["kind"]; title: string; hint?: string }> = [
  { kind: "changed", title: "Changed" },
  { kind: "new", title: "Added" },
  { kind: "removed", title: "Removed from the spec", hint: "Tick a request to move its file to the trash. You will be asked to confirm." },
  { kind: "notImported", title: "Not imported" },
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const describe = (r: SyncResult) =>
  [r.updated && `${r.updated} updated`, r.added && `${r.added} added`, r.deleted && `${r.deleted} deleted`].filter(Boolean).join(", ") || "No files changed";

export const SyncPanel: React.FC<Props> = ({ context, doc, endpoints, activeProject, activeSource, version }) => {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<SyncResult | null>(null);
  const run = useRef(0);

  const ops = useMemo(() => indexOperations(doc, endpoints, activeSource), [doc, endpoints, activeSource]);

  const load = useCallback(async () => {
    const id = ++run.current;
    if (!activeProject || !activeSource) return setLoaded(null);
    try {
      const next = await loadPlan(createSyncIO(context, doc, activeSource, activeProject), activeProject, ops);
      if (id !== run.current) return;
      setLoaded(next);
      setChosen(Object.fromEntries(next.plan.items.map((i) => [i.id, i.kind === "changed" || i.kind === "new"])));
      setError("");
    } catch (e: any) {
      if (id === run.current) setError(e?.message || String(e));
    }
  }, [context, doc, ops, activeProject, activeSource]);

  useEffect(() => {
    setResult(null);
    load();
  }, [load, version]);

  if (error) return <div className="p-3 text-sm text-text">Could not check for spec changes: {error}</div>;
  if (!loaded?.plan.linkedFiles) return null;

  const { plan, warnings } = loaded;
  const isBlocked = (item: SyncItem) => item.targets.length > 0 && item.blocked.length >= item.targets.length;
  const picked = plan.items.filter((i) => chosen[i.id] && !isBlocked(i));
  const untracked = plan.unchanged.filter((t) => !t.hasRecord).length;
  const upToDate = !plan.items.some((i) => i.kind !== "notImported");

  const apply = async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await applyPlan(createSyncIO(context, doc, activeSource, activeProject), ops, loaded, new Set(picked.map((i) => i.id))));
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      reloadOpenTabs();
      await load();
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-text" data-testid="openapi-sync">
      <div>
        <h3 className="text-base font-semibold">Sync changes</h3>
        <p className="text-xs text-comment">
          {plural(plan.linkedFiles, "file")} in this project came from this spec. Syncing updates only what the spec defines; scripts,
          assertions, notes and values you edited stay.
        </p>
      </div>

      {warnings.map((w) => (
        <p key={w} className="text-xs text-comment">{w}</p>
      ))}
      {upToDate && <p className="text-sm">Your requests match the spec.</p>}

      {GROUPS.map(({ kind, title, hint }) => {
        const items = plan.items.filter((i) => i.kind === kind);
        if (!items.length) return null;
        const free = items.filter((i) => !isBlocked(i));
        const all = free.length > 0 && free.every((i) => chosen[i.id]);
        return (
          <div key={kind} className="space-y-2">
            <label className="flex items-center gap-2 px-3 py-2 bg-active rounded text-sm font-medium">
              <input
                type="checkbox"
                checked={all}
                disabled={busy || !free.length}
                onChange={(e) => {
                  const on = e.target.checked;
                  setChosen((c) => ({ ...c, ...Object.fromEntries(free.map((i) => [i.id, on])) }));
                }}
              />
              {title} ({items.length})
            </label>
            {hint && <p className="px-3 text-xs text-comment">{hint}</p>}
            {items.map((item) => (
              <label key={item.id} className="flex items-start gap-2 px-3 py-1 text-xs">
                <input
                  type="checkbox"
                  checked={!!chosen[item.id] && !isBlocked(item)}
                  disabled={busy || isBlocked(item)}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setChosen((c) => ({ ...c, [item.id]: on }));
                  }}
                />
                <span className="min-w-0">
                  <span className="font-mono font-bold break-all">{item.method} {item.path}</span>
                  {item.summary && <span className="text-comment ml-2">{item.summary}</span>}
                  {item.changes.map((c) => <span key={c} className="block font-mono break-all">{c}</span>)}
                  {item.notes.map((n) => <span key={n} className="block text-comment break-all">{n}</span>)}
                  {item.blocked.map((b) => (
                    <span key={b.path} className="block text-comment break-all">
                      Skipped: {relativeTo(activeProject, b.path)} {b.reason}
                    </span>
                  ))}
                </span>
              </label>
            ))}
          </div>
        );
      })}

      {plan.unmatched.length > 0 && (
        <div className="px-3 text-xs text-comment">
          Not matched to an endpoint. It may have been removed from the spec, or the URL was edited:
          {plan.unmatched.map((p) => <span key={p} className="block font-mono break-all">{relativeTo(activeProject, p)}</span>)}
        </div>
      )}

      {result && (
        <div className="text-xs" role="status">
          <b>{describe(result)}.</b>
          {result.skipped.map((p) => <span key={p} className="block">Skipped, unsaved edits: {relativeTo(activeProject, p)}</span>)}
          {result.failed.map((f) => <span key={f} className="block">Failed: {f}</span>)}
        </div>
      )}

      {untracked > 0 && (
        <p className="text-xs text-comment">
          {plural(untracked, "request")} imported before sync existed will also be recorded, so later changes can be told apart from your edits.
        </p>
      )}
      <button
        className="bg-button-primary cursor-pointer text-text px-3 py-1 rounded-sm text-sm disabled:opacity-50 disabled:cursor-not-allowed border border-border"
        disabled={busy || (!picked.length && !untracked)}
        onClick={apply}
      >
        {busy ? "Applying…" : picked.length ? `Apply (${picked.length})` : untracked ? "Start tracking" : "Apply"}
      </button>
    </div>
  );
};
