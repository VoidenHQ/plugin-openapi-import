// src/openapi-import/components/OpenAPIImportPanel.tsx
import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { DocumentTab, PluginContext } from "@voiden/sdk/ui";
import {ExtendedPluginContextExplicit} from '../plugin';
import {
  parseOpenAPI,
  openApiToNodes,
  type EndpointNode,
  type TagNode,
  type OpenAPIDocument,
  generateSelected,
  getFilesExists,
  getJsonMockResponse,
  pickBestContent,
} from "../utils/converter";
import { SyncPanel } from "./SyncPanel";
import { createSyncIO } from "../sync/appIO";
import { recordImport } from "../sync/apply";
import { indexOperations } from "../sync/plan";

type Props = { context: ExtendedPluginContextExplicit };
import "../openapi-plugin.css";
import { ArrowUp, ArrowDown, CircleX, Copy } from "lucide-react";

// ──────────────────────────────────────────────────────────────────────────────
// HTTP Method styling using theme variables
// ──────────────────────────────────────────────────────────────────────────────
const SWAGGER = {
  get: {
    rail: "bg-method-get text-white",
    box: "bg-method-get-light border border-method-get text-method-get rounded",
    method: "get"
  },
  post: {
    rail: "bg-method-post text-white",
    box: "bg-method-post-light border border-method-post text-method-post rounded",
    method: "post"
  },
  put: {
    rail: "bg-method-put text-white",
    box: "bg-method-put-light border border-method-put text-method-put rounded",
    method: "put"
  },
  delete: {
    rail: "bg-method-delete text-white",
    box: "bg-method-delete-light border border-method-delete text-method-delete rounded",
    method: "delete"
  },
  head: {
    rail: "bg-method-head text-white",
    box: "bg-method-head-light border border-method-head text-method-head rounded",
    method: "head"
  },
  patch: {
    rail: "bg-method-patch text-white",
    box: "bg-method-patch-light border border-method-patch text-method-patch rounded",
    method: "patch"
  },
  options: {
    rail: "bg-method-options text-white",
    box: "bg-method-options-light border border-method-options text-method-options rounded",
    method: "options"
  },
  trace: {
    rail: "bg-method-default text-white",
    box: "bg-method-default-light border border-method-default text-method-default rounded",
    method: "trace"
  },
  default: {
    rail: "bg-method-default text-white",
    box: "bg-method-default-light border border-method-default text-method-default rounded",
    method: "default"
  },
} as const;


const methodKey = (m?: string) => (m || "").toLowerCase() as keyof typeof SWAGGER;

// Little helpers
const StatusColor = (code: string) =>
  code.startsWith("2") ? "text-text" : "text-comment";

const CodeBox: React.FC<{ value?: unknown; maxH?: number; json?: boolean }> = ({ value, maxH = 224, json = false }) => {
  if (value === undefined || (value === null && !json)) return null;
  const text = json ? JSON.stringify(value, null, 2) : typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return (
    <pre className="mt-1 border border-border rounded bg-editor p-2 text-xs overflow-auto text-text" style={{ maxHeight: maxH }}>
      <code>{text}</code>
    </pre>
  );
};

// ──────────────────────────────────────────────────────────────────────────────
// Main
// ──────────────────────────────────────────────────────────────────────────────
export const OpenAPIImportPanel: React.FC<Props> = ({ context }) => {
  const [doc, setDoc] = useState<OpenAPIDocument | null>(null);
  const [nodes, setNodes] = useState<TagNode[]>([]);
  const [err, setErr] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [foldedTags, setFoldedTags] = useState<Record<string, boolean>>({});

  const [busy, setBusy] = useState(false);
  const [activeProject, setActiveProject] = useState("");
  const [isSaved, setIsSaved] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number }>({ current: 0, total: 0 });
  const [isLoading, setIsLoading] = useState(true);

  const [activeSource,setActiveSource] = useState("");

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [importCount, setImportCount] = useState(0);

  // read active editor
  const readActiveEditorText = useCallback(() => {
    try {
      const code = context.project.getActiveEditor?.("code");
      const voiden = context.project.getActiveEditor?.("voiden");
      const value =
        (code && typeof code.getText === "function" && code.getText()) || (voiden && typeof voiden.getText === "function" && voiden.getText()) || "";
      return value || "";
    } catch {
      return "";
    }
  }, [context]);

  const applyRaw = useCallback((text: string) => {
    if (!text?.trim()) {
      setDoc(null);
      setNodes([]);
      setErr(null);
      setSelected({});
      setExpanded({});
      setFoldedTags({});
      setIsLoading(false);
      return;
    }
    try {
      const parsed = parseOpenAPI(text);
      const parsedNodes = openApiToNodes(parsed);
      setDoc(parsed);
      setNodes(parsedNodes);
      setErr(null);
      setSelected({});
      setExpanded({});

      // Collapse all tags by default
      const initialFolded: Record<string, boolean> = {};
      parsedNodes.forEach((tag) => {
        initialFolded[tag.id] = true;
      });
      setFoldedTags(initialFolded);

      setIsLoading(false);
    } catch (e: any) {
      setDoc(null);
      setNodes([]);
      setErr(e?.message || "Failed to parse OpenAPI document");
      setIsLoading(false);
    }
  }, []);

  const toLower = (s?: string) => (s ?? "").toLowerCase();

  // if `query` is empty => no filtering; otherwise match against tag, path and endpoint fields
  const filteredNodes = useMemo(() => {
    const q = toLower(query).trim();
    if (!q) return nodes;

    const tagMatches = (label?: string) => toLower(label).includes(q);

    const epMatches = (ep: EndpointNode, pathLabel?: string, tagLabel?: string) => {
      const hay = [
        tagLabel,
        pathLabel,
        ep.method,
        ep.path,
        ep.summary,
        (ep as any).operationId,
        ...(Array.isArray((ep as any).tags) ? (ep as any).tags : []),
      ]
        .map(toLower)
        .join(" ");
      return hay.includes(q);
    };

    // keep structure, prune non-matching children
    const next = nodes
      .map((tag) => {
        const prunedPaths = tag.children
          .map((path) => {
            const eps = path.children.filter((ep) => epMatches(ep, path.label, tag.label));
            // keep a path if it has any matching endpoints OR the path label itself matches
            if (eps.length || tagMatches(path.label)) {
              return { ...path, children: eps.length ? eps : path.children }; // if only path label matched, keep all its eps
            }
            return null;
          })
          .filter(Boolean) as typeof tag.children;

        // keep a tag if it has any matching paths OR the tag itself matches
        if (prunedPaths.length || tagMatches(tag.label)) {
          return { ...tag, children: prunedPaths.length ? prunedPaths : tag.children };
        }
        return null;
      })
      .filter(Boolean) as TagNode[];

    return next;
  }, [nodes, query]);

  // quick count of visible endpoints after filtering
  const visibleCount = useMemo(() => {
    let n = 0;
    filteredNodes.forEach((t) => t.children.forEach((p) => (n += p.children.length)));
    return n;
  }, [filteredNodes]);

  const refreshFromEditor = useCallback(() => applyRaw(readActiveEditorText()), [applyRaw, readActiveEditorText]);

  const flatEndpoints = useMemo<EndpointNode[]>(() => {
    const list: EndpointNode[] = [];
    nodes.forEach((tag) => tag.children.forEach((path) => path.children.forEach((ep) => list.push(ep))));
    return list;
  }, [nodes]);

  const totalSelected = useMemo(() => flatEndpoints.reduce((acc, ep) => acc + (selected[ep.id] ? 1 : 0), 0), [flatEndpoints, selected]);

  const toggleAll = useCallback(
    (checked: boolean) => {
      const next: Record<string, boolean> = {};
      if (checked) flatEndpoints.forEach((f) => (next[f.id] = true));
      setSelected(next);
    },
    [flatEndpoints],
  );

  const toggleTagAll = useCallback((tag: TagNode, checked: boolean) => {
    setSelected((prev) => {
      const copy = { ...prev };
      tag.children.forEach((p) =>
        p.children.forEach((ep) => {
          if (checked) copy[ep.id] = true;
          else delete copy[ep.id];
        }),
      );
      return copy;
    });
  }, []);

  // Check if all endpoints in a tag are selected
  const isTagFullySelected = useCallback((tag: TagNode) => {
    let total = 0;
    let selectedCount = 0;
    tag.children.forEach((p) => {
      p.children.forEach((ep) => {
        total++;
        if (selected[ep.id]) selectedCount++;
      });
    });
    return { isFullySelected: total > 0 && selectedCount === total, isPartiallySelected: selectedCount > 0 && selectedCount < total, total };
  }, [selected]);

  // loose-typed API header info
  const apiInfo = useMemo(() => {
    const anyDoc = doc as any;
    const info = anyDoc?.info ?? {};
    return {
      title: typeof info.title === "string" ? info.title : anyDoc?.title ?? "API",
      version: typeof info.version === "string" ? info.version : anyDoc?.version ?? "",
      description: typeof info.description === "string" ? info.description : anyDoc?.description ?? "",
    };
  }, [doc]);

  const handleGenerate = useCallback(
    async (pickedOverwrite?: number) => {
      if (!doc) return;

      const chosen = flatEndpoints.filter((f) => selected[f.id]);
      if (!chosen.length) return;
      const rootFolderName = apiInfo.title;

      const alreadyExists = await getFilesExists(activeProject, rootFolderName, chosen);
      if (alreadyExists && !pickedOverwrite) {
        // Show modal
        setConfirmOpen(true);
        return;
      } else {
        setConfirmOpen(false);
      }

      if ( !alreadyExists ) {
        pickedOverwrite = 1;
      }

      setBusy(true);
      setProgress({ current: 0, total: chosen.length });

      try {
        const generated = await generateSelected(context, doc, chosen,activeSource, (current, total) => setProgress({ current, total }),{
          activeProject,
          rootFolderName,
          pickedOverwrite,
        });
        // Remembered so a later sync can tell the user's edits from spec changes.
        await recordImport(createSyncIO(context, doc, activeSource, activeProject), indexOperations(doc, flatEndpoints, activeSource), generated);
      } catch (e) {
        console.error("[openapi-import] import failed", e);
      } finally {
        setImportCount((n) => n + 1);
        setBusy(false);
        setIsSaved(true);
        setTimeout(() => {
          setIsSaved(false);
        }, 3000);
      }
    },
    [context, doc, flatEndpoints, selected, activeProject, activeSource, apiInfo.title, apiInfo.version],
  );

  // mount + event wiring
  useEffect(() => {
    const last = (window as any).__voidenOpenAPILastPayload__;
    if (last && typeof last.raw === "string") applyRaw(last.raw);
    else refreshFromEditor();

    // Use the source path captured at click time — by mount time the active tab
    // may already have changed away from the YAML spec file.
    if (last?.activeSource) {
      setActiveSource(last.activeSource);
      return;
    }

    // Fallback: try to read from the current active tab (less reliable)
    const fetchActiveTab = async () => {
      try {
        const tab = await context.tab?.getActiveTab() as DocumentTab;
        const project = await context.project?.getActiveProject();

        let relativePath = tab.source;
        if (project && tab.source) {
          const normalizedSource = tab.source.replace(/\\/g, "/");
          const normalizedProject = project.replace(/\\/g, "/");
          if (normalizedSource.startsWith(normalizedProject)) {
            relativePath = normalizedSource.slice(normalizedProject.length).replace(/^[/\\]+/, "");
          } else {
            relativePath = normalizedSource;
          }
        }

        if (relativePath) setActiveSource(relativePath);
      } catch {
        // leave activeSource as ""
      }
    };
    fetchActiveTab();
  }, []);

  useEffect(() => {
    const EVENT_NAME = "voiden.openapi.process";
    const handler = (e: Event) => {
      const openHelper = (window as any).__voidenOpenOpenAPIPreview__;
      openHelper?.();
      setTimeout(() => openHelper?.(), 200);
      setTimeout(() => openHelper?.(), 400);

      const detail = (e as CustomEvent).detail || {};
      const {
        raw: injectedRaw,
        selectAll = false,
        autoGenerate = false,
        currentActiveProject = "",
        activeSource: payloadActiveSource = "",
      } = detail as { raw?: string; selectAll?: boolean; autoGenerate?: boolean; currentActiveProject?: string; activeSource?: string };

      if (typeof injectedRaw === "string") applyRaw(injectedRaw);
      else refreshFromEditor();

      setActiveProject(currentActiveProject);
      if (payloadActiveSource) setActiveSource(payloadActiveSource);

      setTimeout(() => {
        if (selectAll) toggleAll(true);
        if (autoGenerate) handleGenerate(0);
      }, 0);
    };

    window.addEventListener(EVENT_NAME, handler as EventListener);
    return () => window.removeEventListener(EVENT_NAME, handler as EventListener);
  }, [applyRaw, handleGenerate, refreshFromEditor, toggleAll]);

  // ────────────────────────────────────────────────────────────────────────────
  // UI
  // ────────────────────────────────────────────────────────────────────────────
  if (err) return <div className="p-3 flex text-text flex-col justify-center items-center gap-4 ">
    <CircleX size={40} className="inline mb-0.5 mr-2" />
    <span className="text-sm">OpenAPI parse error: {err}</span>
  </div>;

  if (isLoading) {
    return (
      <div className="p-3 flex flex-col text-text text-sm flex items-center gap-2">
        <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-text"></div>
        <span>Loading OpenAPI document...</span>
      </div>
    );
  }

  if (!nodes.length) {
    return (
      <div className="p-3 text-comment text-sm">
        No OpenAPI document loaded. Open a tab with an OpenAPI 3.0 JSON/YAML document and click the "OpenAPI Preview" button.
      </div>
    );
  }

  return (
    <div className="w-full h-full overflow-hidden openapiplugin">
      <div className="h-full grid grid-cols-[minmax(520px,1fr)_minmax(420px,1fr)] text-text">
        {/* LEFT */}
        <div className="border-r border-border flex flex-col overflow-hidden h-full">
          {/* Header */}
          <div className="border-b border-border bg-panel/80 backdrop-blur flex-shrink-0">
            <div className="px-3 py-2 space-y-2">
              <div className="flex items-baseline gap-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <h2 className="text-base font-semibold">{apiInfo.title}</h2>
                </label>
                {apiInfo.version && <span className="text-xs">v{apiInfo.version}</span>}
                <span className="ml-auto text-[11px] text-comment">
                  Showing <b>{visibleCount}</b> endpoint{visibleCount === 1 ? "" : "s"}
                </span>
              </div>
              {apiInfo.description && <p className="text-xs line-clamp-2 text-comment">{apiInfo.description}</p>}

              {/* Search / Filter */}
              <div className="flex items-center gap-2">
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search tags, path, description…"
                  className="bg-panel placeholder:text-comment rounded-lg outline-none border border-border px-3 py-1 font-mono w-full block relative bg-transparent text-text"
                />
                {query && (
                  <button
                    onClick={() => setQuery("")}
                    className="text-xs px-2 py-1 border border-border rounded hover:bg-hover"
                    title="Clear search"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Select All Section */}
          <div className="px-3 py-2 border-b border-border bg-panel">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={totalSelected === flatEndpoints.length && flatEndpoints.length > 0}
                ref={(el) => {
                  if (el) {
                    const someSelected = totalSelected > 0 && totalSelected < flatEndpoints.length;
                    el.indeterminate = someSelected;
                  }
                }}
                onChange={(e) => toggleAll(e.target.checked)}
                title={totalSelected === flatEndpoints.length ? "Unselect all endpoints" : "Select all endpoints"}
              />
              <span className="text-sm font-medium">Select All ({totalSelected}/{flatEndpoints.length})</span>
            </div>
          </div>

          <div className="flex-1 overflow-auto p-3">
            {filteredNodes.map((tag) => {
              const folded = query ? false : !!foldedTags[tag.id];
              const { isFullySelected, isPartiallySelected } = isTagFullySelected(tag);

              return (
                <div key={tag.id} className="mb-2">
                  {/* Tag header */}
                  <div className="flex items-center gap-3 px-3 py-2 bg-active hover:bg-hover text-text rounded">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isFullySelected}
                        ref={(el) => {
                          if (el) el.indeterminate = isPartiallySelected;
                        }}
                        onChange={(e) => toggleTagAll(tag, e.target.checked)}
                        onClick={(e) => e.stopPropagation()}
                        title={isFullySelected ? "Unselect all endpoints in this section" : "Select all endpoints in this section"}
                      />
                      <div
                        className="font-medium text-sm uppercase tracking-wide cursor-pointer"
                        onClick={() => setFoldedTags((f) => ({ ...f, [tag.id]: !folded }))}
                      >
                        {tag.label || "Default"}
                      </div>
                      <div className="text-sm text-comment">{tag.description ||''}</div>
                    </div>
                    <div className="ml-auto flex items-center gap-3">
                      <div
                        className="text-xs text-text cursor-pointer"
                        onClick={() => setFoldedTags((f) => ({ ...f, [tag.id]: !folded }))}
                      >
                        {folded ? "▶" : "▼"}
                      </div>
                    </div>
                  </div>

                  {!folded && (
                    <div className="mt-2 ml-4 space-y-2">
                      {tag.children.map((path) => (
                        <div key={path.id}>
                          {/* Path label */}
                          <div className="px-1 py-1 text-[11px] text-comment font-mono">{path.label}</div>
                          <div className="space-y-2">
                            {path.children.map((ep) => (
                              <SwaggerOperationRow
                                key={ep.id}
                                ep={ep}
                                checked={!!selected[ep.id]}
                                expanded={!!expanded[ep.id]}
                                onToggleCheck={(v) => setSelected((s) => ({ ...s, [ep.id]: v }))}
                                onToggleExpand={() => setExpanded((x) => ({ ...x, [ep.id]: !x[ep.id] }))}
                              />
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* RIGHT */}
        <div className="border-l border-border flex flex-col min-w-0 h-full overflow-hidden">
          {/* Scrollable content area */}
          <div className="flex-1 overflow-auto p-3">
            {doc && (
              <SyncPanel
                context={context}
                doc={doc}
                endpoints={flatEndpoints}
                activeProject={activeProject}
                activeSource={activeSource}
                version={importCount}
              />
            )}
          </div>

          {/* Footer — always pinned to bottom */}
          <div className="flex-shrink-0 border-t border-border px-3 py-2 flex items-center justify-between gap-3">
            <div className="text-sm text-green-500">
              <b>{isSaved ? "Saved" : ""}</b>
            </div>
            <button
              className="bg-button-primary cursor-pointer text-text px-3 py-1 rounded-sm text-sm disabled:opacity-50 disabled:cursor-not-allowed border border-border"
              disabled={!totalSelected || busy}
              onClick={() => {
                handleGenerate(0);
              }}
            >
              {busy ? `Generating… ${progress.current}/${progress.total}` : "Generate Voiden files"}
            </button>
          </div>
        </div>

        {/* Confirmation popup */}
        {confirmOpen && (
          <div className="absolute inset-x-0 z-50 flex justify-center" style={{ bottom: "50px" }}>
            <div className="pointer-events-auto w-full max-w-[700px] rounded-md border border-border bg-panel text-text shadow-lg">
              {/* Header */}
              <div className="flex items-center justify-between px-4 py-2 border-b border-border">
                <div className="text-sm font-medium">Files already exists</div>
                <button className="text-xs text-comment hover:text-text" onClick={() => setConfirmOpen(false)} title="Close">
                  ✕
                </button>
              </div>

              {/* Body */}
              <div className="px-4 py-3 text-sm space-y-4">
                <p className="text-text">The target files already exists. Do you want to overwrite it or create a new folder?</p>
                <p className="text-comment">Overwriting replaces your scripts, assertions and notes. To keep them, close this and use Sync changes instead.</p>

                <div className="flex items-center justify-center gap-4">
                  <button
                    className="px-4 py-2 rounded bg-active text-text border border-border text-sm font-medium hover:bg-hover"
                    onClick={async () => {
                      handleGenerate(1);
                    }}
                  >
                    Overwrite
                  </button>
                  <button
                    className="px-4 py-2 rounded bg-active text-text border border-border text-sm font-medium hover:bg-hover"
                    onClick={async () => {
                      handleGenerate(2);
                    }}
                  >
                    Create New Folder
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

const SwaggerOperationRow: React.FC<{
  ep: EndpointNode;
  checked: boolean;
  expanded: boolean;
  onToggleCheck: (v: boolean) => void;
  onToggleExpand: () => void;
}> = ({ ep, checked, expanded, onToggleCheck, onToggleExpand }) => {
  const theme = SWAGGER[methodKey(ep.method)] || SWAGGER.default;

  return (
    <div className="w-full space-y-3">
      <div className={`rounded-md overflow-hidden border border-method-${theme.method}`}>
        {/* Header row (flex) */}
        <div
          className="cursor-pointer"
          onClick={() => {
            onToggleExpand();
          }}
        >
          <div className="flex items-stretch w-full">
            <div className={`flex-none w-[30px] shrink-0 grow-0 flex items-center justify-center px-3 py-2 text-xs tracking-wide`}>
              <input
                className="mt-1.5"
                type="checkbox"
                checked={checked}
                onChange={(e) => onToggleCheck(e.target.checked)}
                onClick={(e) => e.stopPropagation()}
                title="Select for generation"
              />
            </div>

            {/* METHOD rail (fixed 70px) */}
            <div
              className={`flex-none w-[50px] shrink-0 grow-0 flex items-center justify-center px-3 py-2 text-xs font-bold uppercase tracking-wide ${theme.rail}`}
            >
              {ep.method.toUpperCase()}
            </div>

            {/* Middle (expands): checkbox + URL (bold) + extra non-bold text */}
            <div className={`flex-1 min-w-0 px-3 py-2 `}>
              <div className="flex items-start gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-xs break-all text-text font-bold">
                    {ep.path}
                    {/* extra text after URL (non-bold) — using ep.summary by default */}
                    {ep.summary ? <span className="font-normal text-comment ml-2">{ep.summary}</span> : null}
                  </div>
                </div>
              </div>
            </div>

            {/* Right (content-sized) — button pinned to the right */}
            <div className={`shrink-0 px-3 flex items-center py-2 `}>
              <div className="">
                <button
                  className="text-[11px] text-comment hover:text-text shrink-0"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleExpand();
                  }}
                >
                  {expanded ? <ArrowUp size={14}/> : <ArrowDown size={14} />}
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* details (inline) */}
        {expanded && (
          <div className={`border-t border-method-${theme.method} p-3 bg-active`}>
            <OperationDetails ep={ep} />
          </div>
        )}
      </div>
    </div>
  );
};

// ──────────────────────────────────────────────────────────────────────────────
// Details (Parameters / Request / Responses)
// ──────────────────────────────────────────────────────────────────────────────
const OperationDetails: React.FC<{ ep: EndpointNode; dense?: boolean }> = ({ ep, dense }) => {
  const rawOp: any = (ep as any).raw || ep || {};
  const parameters: any[] = Array.isArray(ep.parameters) ? ep.parameters : Array.isArray(rawOp.parameters) ? rawOp.parameters : [];
  const requestBody = ep.requestBody ?? rawOp.requestBody ?? {};
  const responses = ep.responses ?? rawOp.responses ?? {};

  // ── Example synthesizer (tiny, non-recursive beyond a safe depth) ──────────
  function synthesizeExampleFromSchema(schema: any, depth = 0): any {
    if (!schema || depth > 6) return null;

    if (schema.const !== undefined) return schema.const;
    if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
    if (schema.default !== undefined) return schema.default;
    if (schema.example !== undefined) return schema.example;

    const t = schema.type || (schema.properties ? "object" : schema.items ? "array" : undefined);

    switch (t) {
      case "object": {
        const props = schema.properties || {};
        const out: any = {};
        for (const [key, propSchema] of Object.entries<any>(props)) {
          out[key] = synthesizeExampleFromSchema(propSchema, depth + 1);
        }
        // required-only fallback if no properties populated
        if (!Object.keys(out).length && Array.isArray(schema.required)) {
          for (const key of schema.required) out[key] = null;
        }
        return out;
      }
      case "array": {
        const item = schema.items || {};
        // cap array size to 1 to keep panel small
        return [synthesizeExampleFromSchema(item, depth + 1)];
      }
      case "integer":
      case "number":
        return 0;
      case "boolean":
        return false;
      case "string":
        if (schema.format === "date-time") return new Date().toISOString();
        if (schema.format === "date") return new Date().toISOString().slice(0, 10);
        if (schema.format === "uuid") return "00000000-0000-0000-0000-000000000000";
        if (schema.format === "email") return "user@example.com";
        return "string";
      default: {
        if (schema.anyOf?.length) return synthesizeExampleFromSchema(schema.anyOf[0], depth + 1);
        if (schema.oneOf?.length) return synthesizeExampleFromSchema(schema.oneOf[0], depth + 1);
        if (schema.allOf?.length) {
          return schema.allOf.reduce((acc: any, s: any) => {
            const v = synthesizeExampleFromSchema(s, depth + 1);
            return typeof acc === "object" && acc && typeof v === "object" && v ? { ...acc, ...v } : acc ?? v;
          }, {});
        }
        return null;
      }
    }
  }

  // Request body
  const bestReq = pickBestContent(requestBody?.content);
  const reqJson = bestReq?.content;
  const reqSchema = reqJson?.schema;
  const reqExampleExplicit = reqJson?.example ?? reqJson?.examples?.default?.value ?? reqSchema?.example ?? reqSchema?.examples?.default?.value;
  const reqExample = reqExampleExplicit ?? (reqSchema ? synthesizeExampleFromSchema(reqSchema) : undefined);

  // Local UI state for tabs
  const [reqView, setReqView] = React.useState<"example" | "schema">(reqExample != null ? "example" : "schema");
  const [respView, setRespView] = React.useState<Record<string, "example" | "schema">>({});
  const responseEntries = Object.entries<any>(responses);
  const defaultStatus = responseEntries.find(([code]) => code.startsWith("2"))?.[0] ?? responseEntries[0]?.[0] ?? "";
  const [selectedStatus, setSelectedStatus] = React.useState(defaultStatus);
  const [copyStatus, setCopyStatus] = React.useState<"idle" | "copied" | "failed">("idle");

  React.useEffect(() => {
    setSelectedStatus(defaultStatus);
  }, [ep.id, defaultStatus]);

  const selectedResponse = responses[selectedStatus];
  const mockResponse = React.useMemo(() => getJsonMockResponse(selectedResponse), [selectedResponse]);

  React.useEffect(() => setCopyStatus("idle"), [mockResponse]);

  React.useEffect(() => {
    if (copyStatus === "idle") return;
    const timeout = window.setTimeout(() => setCopyStatus("idle"), 1500);
    return () => window.clearTimeout(timeout);
  }, [copyStatus]);

  const copyMockResponse = async () => {
    if (mockResponse?.example === undefined) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(mockResponse.example, null, 2));
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  };

  // Tiny toggle header
  const Tabs: React.FC<{
    available: { example: boolean; schema: boolean };
    value: "example" | "schema";
    onChange: (v: "example" | "schema") => void;
  }> = ({ available, value, onChange }) => {
    const hasBoth = available.example && available.schema;
    if (!hasBoth) {
      return <div className="text-[11px] text-text mt-1">{available.example ? "Example" : "Schema"}</div>;
    }
    return (
      <div className="flex items-center text-text gap-3 text-[12px] mt-1">
        <button className={`hover:underline ${value === "example" ? "font-semibold" : ""}`} onClick={() => onChange("example")} type="button">
          Example
        </button>
        <span className="text-text">|</span>
        <button className={`hover:underline ${value === "schema" ? "font-semibold" : ""}`} onClick={() => onChange("schema")} type="button">
          Schema
        </button>
      </div>
    );
  };

  return (
    <div className={dense ? "space-y-3" : "space-y-4"}>
      {/* Parameters */}
      <section>
        <h4 className="text-[12px] font-semibold mb-1 text-text">Parameters</h4>
        {parameters.length === 0 ? (
          <div className="text-xs text-comment">No parameters</div>
        ) : (
          <div className="overflow-auto">
            <table className="w-full text-xs border-separate border-spacing-y-1">
              <thead className="text-comment">
                <tr>
                  <th className="text-left font-normal">Name</th>
                  <th className="text-left font-normal">In</th>
                  <th className="text-left font-normal">Type</th>
                  <th className="text-left font-normal">Required</th>
                  <th className="text-left font-normal">Description</th>
                </tr>
              </thead>
              <tbody>
                {parameters.map((p, i) => {
                  const t = p.schema?.type ?? p.type ?? (p.schema?.items ? `array<${p.schema.items?.type || "object"}>` : "");
                  return (
                    <tr key={i} className="align-top text-text">
                      <td className="pr-3 font-mono">{p.name}</td>
                      <td className="pr-3">{p.in}</td>
                      <td className="pr-3">{t}</td>
                      <td className="pr-3">{p.required ? "Yes" : "No"}</td>
                      <td className="pr-3 text-comment">{p.description || ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Request body */}
      <section>
        <h4 className="text-[12px] font-semibold mb-1 text-text">Request body</h4>
        {!requestBody || (!reqSchema && reqExample == null) ? (
          <div className="text-xs text-comment">No body</div>
        ) : (
          <>
            <div className="text-[11px] text-comment mb-1">Content-Type: {bestReq?.type}</div>
            {requestBody.description && <div className="text-xs text-comment mb-1">{requestBody.description}</div>}

            <Tabs available={{ example: reqExample != null, schema: !!reqSchema }} value={reqView} onChange={setReqView} />

            {reqView === "example" && reqExample != null && <CodeBox value={reqExample} />}
            {reqView === "schema" && reqSchema != null && <CodeBox value={reqSchema} />}
          </>
        )}
      </section>

      {/* Responses */}
      <section>
        <h4 className="text-[12px] font-semibold mb-2 text-text">Responses</h4>
        {responseEntries.length === 0 ? (
          <div className="text-xs text-comment">No responses</div>
        ) : (
          <div className="rounded border border-border p-2">
            <h5 className="text-xs font-semibold mb-2 text-text">JSON mock response</h5>
            <label className="block text-[11px] text-comment mb-1" htmlFor={`openapi-response-status-${ep.id}`}>Response status</label>
            <select
              id={`openapi-response-status-${ep.id}`}
              className="w-full rounded border border-border bg-editor px-2 py-1 text-xs text-text"
              value={selectedStatus}
              onChange={(event) => setSelectedStatus(event.target.value)}
            >
              {responseEntries.map(([code, response]) => (
                <option key={code} value={code}>{code}{response?.description ? ` — ${response.description}` : ""}</option>
              ))}
            </select>

            <div className={`mt-2 text-xs font-semibold ${StatusColor(selectedStatus)}`}>{selectedStatus}</div>
            {selectedResponse?.description && <div className="text-xs text-comment mt-0.5">{selectedResponse.description}</div>}

            {mockResponse?.example !== undefined ? (
              <>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <div className="text-[10px] text-comment">Content-Type: {mockResponse.type}</div>
                  <button
                    className="flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-text hover:bg-active disabled:cursor-not-allowed disabled:opacity-50"
                    type="button"
                    onClick={copyMockResponse}
                  >
                    <Copy size={12} aria-hidden="true" />
                    <span aria-live="polite">{copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy failed" : "Copy JSON"}</span>
                  </button>
                </div>
                <CodeBox value={mockResponse.example} json />
              </>
            ) : (
              <div className="mt-2 text-xs text-comment">JSON mock preview requires application/json or application/*+json content with an example or schema.</div>
            )}
          </div>
        )}

        <div className="mt-2 space-y-2">
          {responseEntries.map(([code, resp]) => {
            const bestResp = pickBestContent(resp?.content);
            const body = bestResp?.content;
            const schema = body?.schema;
            const explicit = body?.example ?? body?.examples?.default?.value ?? schema?.example ?? schema?.examples?.default?.value;
            const example = explicit ?? (schema ? synthesizeExampleFromSchema(schema) : undefined);

            const current = respView[code] ?? (example != null ? "example" : "schema");
            const setCurrent = (v: "example" | "schema") => setRespView((m) => ({ ...m, [code]: v }));

            return (
              <div key={code} className="rounded border border-border p-2">
                <div className={`text-xs font-semibold ${StatusColor(code)}`}>{code}</div>
                {bestResp?.type && <div className="text-[10px] text-comment mb-1">Content-Type: {bestResp.type}</div>}
                {resp?.description && <div className="text-xs text-comment mt-0.5">{resp.description}</div>}

                <Tabs available={{ example: example != null, schema: !!schema }} value={current} onChange={setCurrent} />

                {current === "schema" && schema != null && <CodeBox value={schema} />}
                {current === "example" && example != null && <CodeBox value={example} />}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
};

export default OpenAPIImportPanel;
