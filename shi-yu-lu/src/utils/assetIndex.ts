import { extractAssetMarkdownUrls, readAssetMetadata, removeAssetFile, resolveAssetPath, writeAssetMetadata } from './assetStorage';
import { workspace, type WorkspaceEntry } from './workspace';

const INDEX_KEY = '.asset-index.json';
const INDEX_VERSION = 1;
export interface AssetIndex { version: number; map: Record<string, string[]>; }
export interface RebuildProgress { phase: 'scan' | 'index'; processed: number; total: number; current?: string; }
export interface RebuildSignal { aborted: boolean; }

function extract(content: string, root: string, markdownPath: string) { return extractAssetMarkdownUrls(content).map(url => resolveAssetPath(root, markdownPath, url)).filter((path): path is string => Boolean(path)); }
function flatten(entries: WorkspaceEntry[]): WorkspaceEntry[] { return entries.flatMap(entry => 'directory' in entry ? [entry, ...flatten(entry.children)] : [entry]); }

/** Structural check so a truncated or hand-edited index is treated as missing and rebuilt. */
export function isValidAssetIndex(value: unknown): value is AssetIndex {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AssetIndex>;
  if (candidate.version !== INDEX_VERSION || !candidate.map || typeof candidate.map !== 'object' || Array.isArray(candidate.map)) return false;
  return Object.values(candidate.map).every(refs => Array.isArray(refs) && refs.every(ref => typeof ref === 'string'));
}

export async function loadAssetIndex(_root: string): Promise<AssetIndex | null> {
  const bytes = await readAssetMetadata(INDEX_KEY); if (!bytes) return null;
  try { const index: unknown = JSON.parse(new TextDecoder().decode(bytes)); return isValidAssetIndex(index) ? index : null; } catch { return null; }
}
export async function saveAssetIndex(_root: string, index: AssetIndex): Promise<void> {
  await writeAssetMetadata(INDEX_KEY, new TextEncoder().encode(JSON.stringify(index)));
}
export async function addAssetRef(root: string, assetPath: string, markdownPath: string): Promise<void> {
  const index = (await loadAssetIndex(root)) ?? (await ensureAssetIndex(root));
  index.map[assetPath] = [...new Set([...(index.map[assetPath] || []), markdownPath])];
  try { await saveAssetIndex(root, index); } catch (error) { await removeAssetFile(assetPath).catch(() => undefined); throw error; }
}
export async function removeAssetRef(root: string, assetPath: string, markdownPath: string): Promise<boolean> {
  const index = (await loadAssetIndex(root)) ?? (await ensureAssetIndex(root));
  const refs = (index.map[assetPath] || []).filter(ref => ref !== markdownPath);
  if (refs.length) index.map[assetPath] = refs; else delete index.map[assetPath];
  await saveAssetIndex(root, index); return refs.length === 0;
}
export async function rebuildAssetIndex(root: string, onProgress?: (value: RebuildProgress) => void, signal?: RebuildSignal): Promise<{ indexed: number; orphaned: number }> {
  onProgress?.({ phase: 'scan', processed: 0, total: 0 });
  const markdown = flatten(await workspace.refresh()).filter((entry): entry is Extract<WorkspaceEntry, { file: unknown }> => 'file' in entry && /\.(md|markdown)$/i.test(entry.name));
  const index: AssetIndex = { version: INDEX_VERSION, map: {} };
  for (let i = 0; i < markdown.length; i += 1) {
    if (signal?.aborted) return { indexed: 0, orphaned: 0 };
    const file = markdown[i], content = await workspace.readText(file.path) || '';
    for (const path of extract(content, root, file.path)) index.map[path] = [...new Set([...(index.map[path] || []), file.path])];
    onProgress?.({ phase: 'index', processed: i + 1, total: markdown.length, current: file.path });
  }
  await saveAssetIndex(root, index);
  return { indexed: Object.keys(index.map).length, orphaned: 0 };
}

let ensureTask: Promise<AssetIndex> | null = null;

/** Bridge calls intentionally drop in-flight state; a workspace switch also drops it. */
export function resetAssetIndexEnsureState(): void {
  ensureTask = null;
}

/**
 * Returns a valid index, rebuilding from a full workspace scan when the file is
 * missing or malformed. Concurrent callers share one scan, and nothing is
 * written until the scan completes, so a cancelled rebuild leaves no partial
 * index behind.
 */
export async function ensureAssetIndex(
  root: string,
  onProgress?: (value: RebuildProgress) => void,
  signal?: RebuildSignal,
): Promise<AssetIndex> {
  const current = await loadAssetIndex(root);
  if (current) return current;

  if (!ensureTask) {
    const task = rebuildAssetIndex(root, onProgress, signal)
      .then(async () => {
        if (signal?.aborted) throw new Error('资产索引重建已取消');
        const rebuilt = await loadAssetIndex(root);
        if (!rebuilt) throw new Error('资产索引重建失败');
        return rebuilt;
      })
      .finally(() => { if (ensureTask === task) ensureTask = null; });
    ensureTask = task;
  }
  return ensureTask;
}
