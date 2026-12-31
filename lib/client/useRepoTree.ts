"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { postJson } from "./api";
import { analyzeRepoLanguages } from "../fileFilter.js";
import { applyListing } from "./tree";
import type { DirListing, RepoData } from "./types";

export interface TreeLoader {
  // Folders being listed right now, and folders whose listing failed (with why).
  loading: Set<string>;
  failed: Map<string, string>;
  loadDir: (path: string) => Promise<void>;
}

const IDLE: TreeLoader = { loading: new Set(), failed: new Map(), loadDir: async () => {} };

// Lists the folders of a huge repo as the user opens them, through the server's tree index
// for the commit. There is no background crawl: what the user opens is what gets listed.
export function useRepoTree(repo: RepoData | null, setRepo: (update: (prev: RepoData | null) => RepoData | null) => void): TreeLoader {
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Map<string, string>>(new Map());
  // The current repo for async work started earlier.
  const latest = useRef(repo);
  useLayoutEffect(() => {
    latest.current = repo;
  });
  const inFlight = useRef(new Map<string, Promise<void>>());

  const merge = useCallback(
    (sha: string, listing: DirListing) => {
      setRepo((prev) => {
        if (!prev || prev.sha !== sha || !prev.lazy) return prev;
        const current = { files: prev.files, dirs: prev.dirs ?? [], listed: prev.listed ?? [] };
        const next = applyListing(current, listing);
        if (next === current && listing.indexId === prev.indexId) return prev;
        return {
          ...prev,
          files: next.files,
          dirs: next.dirs,
          listed: next.listed,
          complete: next.dirs.length === 0,
          indexId: listing.indexId ?? prev.indexId,
          analysis: next.files === prev.files ? prev.analysis : analyzeRepoLanguages(next.files),
        };
      });
    },
    [setRepo],
  );

  const loadDir = useCallback(
    (path: string) => {
      const running = inFlight.current.get(path);
      if (running) return running;
      const r = latest.current;
      if (!r) return Promise.resolve();
      setLoading((s) => new Set(s).add(path));
      const job = postJson<DirListing>("/api/tree", { owner: r.owner, repo: r.repo, sha: r.sha, path })
        .then((listing) => {
          merge(r.sha, listing);
          setFailed((m) => {
            if (!m.has(path)) return m;
            const next = new Map(m);
            next.delete(path);
            return next;
          });
        })
        .catch((err: Error) => setFailed((m) => new Map(m).set(path, err.message)))
        .finally(() => {
          inFlight.current.delete(path);
          setLoading((s) => {
            const next = new Set(s);
            next.delete(path);
            return next;
          });
        });
      inFlight.current.set(path, job);
      return job;
    },
    [merge],
  );

  if (!repo?.lazy) return IDLE;
  return { loading, failed, loadDir };
}
