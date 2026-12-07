// Moved from pages/api/resolvers.ts (Phase 1: untangle inside the console).
import type { AuthArg } from "./types.js";
import { getApiModel, readCompiledData, type ModelInspection } from "./lib/task-api.js";
import { getApiTask, getLanguageLexicon } from "./lib/api.js";
import { unparse } from "@graffiticode/parser";

export async function getTask({ auth, id }) {
  try {
    const apiTask = await getApiTask({ id, auth });
    const taskList = Array.isArray(apiTask) ? apiTask : [apiTask];
    const taskData = taskList[0] || apiTask;
    const code = taskData.code;
    const codeStr = JSON.stringify(code, null, 2);
    let src = "";
    try {
      const lexicon = await getLanguageLexicon(taskData.lang, auth?.token);
      src = unparse(code, lexicon || {});
    } catch (err) {
      console.error("getTask: failed to unparse", err);
    }
    const langs = taskList
      .map(t => t && t.lang)
      .filter(l => typeof l === "string" && l.length > 0);
    return { id, lang: taskData.lang, code: codeStr, src, langs };
  } catch (error) {
    console.error("getTask()", "ERROR", error);
    throw new Error(`Failed to get task: ${error.message}`);
  }
}

// A task's compiled data. A connection is a full-account feature, so a
// free-plan caller's connectionId is ignored: it previews like any other item.
// A failed request throws a DataRequestError (error handling 3d) with the
// public fields, never reads as no data; null data is a successful answer.
// Every caller reads this way: the console, MCP, REST and revise (app#154).
export async function readItemDataOrFail({ auth, id, connectionId = null }: { auth: AuthArg; id: string; connectionId?: string | null }) {
  return readCompiledData({ authToken: auth.token, id, connectionId: auth.freePlan ? null : connectionId });
}

// One stage of a task chain's compiler model (console Model tab, plan PR C):
// GET /model's whole inspection, diagnostics included. Stage 0 is the head.
// A failed request throws a DataRequestError, as readItemDataOrFail does.
export async function readItemModel({ auth, id, stage = 0 }: { auth: AuthArg; id: string; stage?: number }): Promise<ModelInspection> {
  return getApiModel({ authToken: auth.token, id, stage });
}
