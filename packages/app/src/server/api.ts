import bent from "bent";
import { coreConfig } from "@graffiticode-app/core/config";
import { withApiIdentity } from "@graffiticode-app/core/lib/api-identity";

// The installation's API host, read at use time (core config).
const apiUrl = () => coreConfig().apiUrl;

export const getBaseUrlForApi = () => apiUrl();

export type TaskAuth = { uid?: string; token?: string };

// GET /task?id= — returns the api-store task. Throws bent StatusError on
// non-2xx (e.g. 401/403 when the caller lacks access to a locked task), which
// callers inspect via `err.statusCode` to drive access control.
export async function getApiTask({ auth, id }: { auth?: TaskAuth; id: string }) {
  const headers: Record<string, string> = {};
  if (auth?.token) headers["Authorization"] = auth.token;
  const getApiJSON = bent(apiUrl(), "GET", "json");
  const { status, error, data: task } = await getApiJSON(`/task?id=${encodeURIComponent(id)}`, null, await withApiIdentity(headers, { path: "/task" }));
  if (status !== "success") {
    throw new Error(`failed to get task ${id}: ${error?.message}`);
  }
  return task;
}

// POST /task — mints a task and returns { id, ... }. When isPublic is set the
// Authorization header is dropped so the task is created as world-readable.
export async function postTask({
  auth,
  task,
  ephemeral,
  isPublic,
}: {
  auth?: TaskAuth;
  task: any;
  ephemeral?: boolean;
  isPublic?: boolean;
}) {
  const storageType = (ephemeral && "ephemeral") || "persistent";
  const headers: Record<string, string> = { "x-graffiticode-storage-type": storageType };
  if (!isPublic && auth?.token) {
    headers["Authorization"] = auth.token;
  }
  const postApiJSON = bent(apiUrl(), "POST", "json");
  const { data } = await postApiJSON("/task", { task }, await withApiIdentity(headers, { path: "/task" }));
  return data;
}

// GET /data?id= — returns the compiled data model for a task (the input the
// form view renders from). Useful for debugging what /form receives.
// The token travels in a header, never the URL.
export async function getData({ accessToken, id }: { accessToken?: string; id: string }) {
  const get = bent(apiUrl(), "GET", "json", 200, await withApiIdentity(accessToken ? { authorization: accessToken } : undefined, { path: "/data" }));
  const resp = await get(`/data?${new URLSearchParams({ id }).toString()}`);
  return resp?.data ?? resp;
}

// POST /compile — binds runtime `data` to task `id`, producing a data-bound
// record. The returned id is the chained task id that captures the new state.
export async function postApiCompile({
  accessToken,
  id,
  data,
}: {
  accessToken?: string;
  id: string;
  data: any;
}) {
  const headers: Record<string, string> = {
    "x-graffiticode-storage-type": "persistent",
  };
  if (accessToken) headers["authorization"] = accessToken;
  const post = bent(apiUrl(), "POST", "json", await withApiIdentity(headers, { path: "/compile" }));
  const resp = await post("/compile", { id, data });
  if (resp.status !== "success") {
    throw new Error(`failed to post compile ${id}: ${resp.status}`);
  }
  return resp;
}
