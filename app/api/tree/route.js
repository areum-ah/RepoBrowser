import { listFolder, repoParams } from "@/lib/github.js";
import { jsonError } from "@/lib/llm.js";

// Lists one folder of a huge repo: { owner, repo, sha, path }. The server's tree index for the
// commit does the work, so every visitor shares the listings, and the answer is the same
// whether or not the server still had the folder in memory. `indexId` changes when the server
// started a new index (after an eviction or a restart); a commit never changes, so what the
// browser already has stays correct either way.
export async function POST(req) {
  try {
    const body = await req.json();
    const { owner, repo, sha } = repoParams(body);
    const path = typeof body.path === "string" ? body.path.replace(/\/+$/, "") : "";
    return Response.json(await listFolder(owner, repo, sha, path));
  } catch (error) {
    console.error("POST /api/tree:", error);
    return jsonError(error.message, error.status || 500);
  }
}
