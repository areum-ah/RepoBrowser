// Pure helpers for huge repos whose tree is listed folder by folder: merging a folder listing
// into the known files, and which folder a search typed as a path needs. No React or network
// code, so they can be tested alone.
import type { DirItem, DirListing, FileItem } from "./types";

export interface LazyTree {
  files: FileItem[];
  // Folders known but not listed yet.
  dirs: DirItem[];
}

// Adds one folder listing: its files, and its subfolders as folders still to list. A commit
// never changes, so a listing only ever adds. Returns the same object when nothing changed.
export function applyListing(tree: LazyTree, listing: DirListing): LazyTree {
  const known = new Set(tree.files.map((f) => f.path));
  const added = listing.files.filter((f) => !known.has(f.path));
  const wasPending = tree.dirs.some((d) => d.path === listing.path);
  const pending = new Set(tree.dirs.map((d) => d.path));
  // A subfolder that has files already was listed before (say, on the way to a file opened
  // from a link), so it isn't pending again.
  const listed = listing.dirs.length ? new Set(tree.files.map((f) => f.path.slice(0, Math.max(0, f.path.lastIndexOf("/"))))) : null;
  const newDirs = listing.dirs.filter((d) => !pending.has(d.path) && !listed!.has(d.path));
  if (!added.length && !wasPending && !newDirs.length) return tree;
  const dirs = [...(wasPending ? tree.dirs.filter((d) => d.path !== listing.path) : tree.dirs), ...newDirs];
  return { files: added.length ? [...tree.files, ...added] : tree.files, dirs };
}

// For a search typed as a path ("drivers/net/e1000"), the deepest pending folder on that
// path, which has to be listed before the search can match anything below it. Null when the
// query is not a path or nothing is pending.
export function dirForQuery(query: string, dirs: DirItem[]): string | null {
  const q = query.trim().replace(/^\.?\//, "").toLowerCase();
  if (!q.includes("/")) return null;
  const parts = q.split("/");
  const pending = new Map(dirs.map((d) => [d.path.toLowerCase(), d.path]));
  // Every prefix of whole segments, plus the full query (a folder name may be complete).
  for (let i = parts.length; i >= 1; i--) {
    const hit = pending.get(parts.slice(0, i).join("/"));
    if (hit) return hit;
  }
  return null;
}
