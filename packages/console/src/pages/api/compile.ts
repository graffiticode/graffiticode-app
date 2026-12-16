import type { NextApiRequest, NextApiResponse } from "next";
import bent from "bent";
import { freePlanEnforced, readAccess } from "@graffiticode-app/core/lib/account-access";
import { getBaseUrlForApi } from "@graffiticode-app/core/lib/api";
import { client as authClient } from "../../lib/auth";
import { getCredentialsForApiKey } from "@graffiticode-app/core/lib/api-credentials";
import { buildFreePlanDisabledError, freePlanEnabled, getFreePlanCredentials, isFreePlanRequest } from "@graffiticode-app/core/lib/free-plan-context";
import { checkBurstLimit, BURST } from "@graffiticode-app/core/lib/free-plan-throttle";
import { withInstallation } from "../../lib/with-installation";
import { withApiIdentity } from "@graffiticode-app/core/lib/api-identity";

async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Free-Plan-Session");

  if (req.method === "OPTIONS") {
    res.status(200).end();
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "method_not_allowed" });
    return;
  }

  let freePlan: Awaited<ReturnType<typeof isFreePlanRequest>>;
  try {
    freePlan = await isFreePlanRequest(req);
    // An installation without a free plan refuses anonymous compiles, before
    // any burst accounting or trial-credential lookup.
    if (freePlan.freePlan && !freePlanEnabled()) throw buildFreePlanDisabledError();
    // This proxy reaches a compiler service, and until now nothing bounded how
    // often an anonymous caller could do that.
    if (freePlan.freePlan) {
      await checkBurstLimit(freePlan.sessionNamespace, BURST.COMPILE);
    }
  } catch (err) {
    const status = (err as any)?.status || 401;
    const payload = (err as any)?.payload || { error: "free_plan_session_invalid" };
    res.status(status).json(payload);
    return;
  }
  const incomingAuth = (req.headers.authorization as string) || "";
  let downstreamAuth: string;
  let callerUid: string | null = null;

  if (freePlan.freePlan) {
    try {
      const { idToken } = await getFreePlanCredentials();
      downstreamAuth = idToken;
    } catch (err) {
      res.status(500).json({ error: "free_plan_misconfigured", message: err instanceof Error ? err.message : String(err) });
      return;
    }
  } else {
    if (!incomingAuth) {
      res.status(401).json({ error: "unauthenticated" });
      return;
    }
    // If incomingAuth is a Firebase ID token / signed JWT, forward as-is.
    // If it's a raw api key, exchange it for a Firebase ID token first
    // (api.graffiticode.org's auth middleware doesn't accept raw api keys).
    try {
      callerUid = (await authClient.verifyToken(incomingAuth))?.uid ?? null;
      downstreamAuth = incomingAuth;
    } catch {
      try {
        const { idToken, uid } = await getCredentialsForApiKey(incomingAuth) as { idToken: string; uid?: string };
        callerUid = uid ?? null;
        downstreamAuth = idToken;
      } catch (err) {
        res.status(401).json({ error: "invalid_credential", message: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
  }

  // A free-plan compile runs under the shared trial account, which owns no
  // connection: it never runs through one.
  //
  // A Free account (no paid subscription) compiles too, for previews and form
  // interaction, but never through its connection: that would write outside
  // publishing, which reaches the connection server-side (writes.ts). Only the
  // connection fields go; the compile itself still runs.
  let stripConnection = freePlan.freePlan;
  if (!stripConnection && freePlanEnforced()) {
    try {
      stripConnection = !callerUid || (await readAccess(callerUid)).tier !== "paid";
    } catch {
      // Unverified: compile without the connection rather than refuse a preview.
      stripConnection = true;
    }
  }
  if (stripConnection && req.body && typeof req.body === "object") {
    delete req.body.connectionId;
    delete req.body.idempotencyKey;
  }
  try {
    const headers = {
      authorization: downstreamAuth,
      "x-graffiticode-storage-type": "persistent",
    };
    const post = bent(getBaseUrlForApi(), "POST", "json", await withApiIdentity(headers, { path: "/compile" }));
    const resp = await post("/compile", req.body);
    res.status(200).json(resp);
  } catch (err: any) {
    const status = typeof err?.statusCode === "number" ? err.statusCode : 502;
    let body: unknown = { error: "compile_proxy_failed", message: err?.message };
    if (typeof err?.json === "function") {
      try {
        body = await err.json();
      } catch {
        // fall back to default body
      }
    }
    res.status(status).json(body);
  }
}

export default withInstallation(handler);
