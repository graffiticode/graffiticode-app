// POST /api/internal/act-as-grant: act-as grants for MCP and OpenAPI, signed
// with this console's ACT_AS_GRANT_SECRET (src/lib/act-as-grant.ts).
//
//   ACT_AS_GRANT_CALLERS  comma-separated service accounts allowed
//                         (default: mcp-run@ and openapi-run@graffiticode-app)
import type { NextApiRequest, NextApiResponse } from "next";
import { OAuth2Client } from "google-auth-library";
import { signGrant } from "@graffiticode-app/core/act-as";
import { ACT_AS_GRANT_AUDIENCE } from "@graffiticode-app/core/act-as-grant-route";
import { verifyUserToken } from "@graffiticode-app/core/auth";
import { actAsGrantAnswer, parseGrantCallers } from "../../../lib/act-as-grant";

const client = new OAuth2Client();

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  try {
    const answer = await actAsGrantAnswer({
      callerIdentity: req.headers["x-caller-identity"],
      authorization: req.headers.authorization,
      body: req.body,
    }, {
      audience: ACT_AS_GRANT_AUDIENCE,
      callers: parseGrantCallers(process.env.ACT_AS_GRANT_CALLERS),
      verifyIdToken: async ({ idToken, audience }) => (await client.verifyIdToken({ idToken, audience })).getPayload(),
      verifyUserToken,
      sign: signGrant,
      freePlanUid: process.env.FREE_PLAN_UID,
      evalUid: process.env.EVAL_UID,
    });
    if (answer.status !== 200) console.warn("act-as-grant: refused", answer.status, answer.refusal);
    return res.status(answer.status).json(answer.body);
  } catch (err) {
    // Signing without a usable secret, or a verifier fault: no grant, and no fallback.
    console.error("act-as-grant: failed", (err as Error)?.message ?? err);
    return res.status(503).json({ error: "Unavailable" });
  }
}
