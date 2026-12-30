import { generateSelected, type OpenAPIDocument } from "../utils/converter";
import type { SyncIO } from "./apply";
import { normalizePath } from "./plan";
// @ts-ignore provided by the host app at runtime
import { useEditorStore } from "@/core/editors/voiden/VoidenEditor";
// @ts-ignore provided by the host app at runtime
import { getQueryClient } from "@/main";

/** Sync's file access, through the app. */
export const createSyncIO = (context: any, doc: OpenAPIDocument, spec: string, activeProject: string): SyncIO => {
  const electron = (window as any).electron;
  return {
    listVoidFiles: async (project) => {
      const files: Array<{ filePath: string; content: string }> = await electron.voiden.getApyFiles(project);
      return files
        .filter((f) => !/\/(node_modules|\.[^/]+)\//.test(normalizePath(f.filePath).slice(project.length)))
        .map((f) => ({ path: f.filePath, content: f.content }));
    },
    read: (path) => electron.files.read(path),
    write: (path, content) => electron.files.write(path, content),
    trash: async (paths) => {
      await electron.files.deleteItems(paths.map((path) => ({ path, name: normalizePath(path).split("/").pop(), type: "file" })));
      const stats = await Promise.all(paths.map((path) => electron.files.stat(path)));
      return paths.filter((_, i) => !stats[i].exists);
    },
    unsavedPaths: async () => {
      const unsaved = useEditorStore.getState().unsaved ?? {};
      const { tabs = [] } = (await electron.state.getPanelTabs("main")) ?? {};
      return new Set<string>(tabs.filter((t: any) => t.source && unsaved[t.id] !== undefined).map((t: any) => normalizePath(t.source)));
    },
    generate: (endpoints, rootPath) =>
      generateSelected(context, doc, endpoints, spec, undefined, { activeProject, rootPath, keepExisting: true }),
  };
};

/** The app doesn't reload open tabs after its own writes; without this a tab could save its old content over the sync. */
export const reloadOpenTabs = () => getQueryClient()?.invalidateQueries({ queryKey: ["tab:content"], exact: false });
