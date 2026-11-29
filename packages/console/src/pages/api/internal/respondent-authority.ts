// POST /api/internal/respondent-authority { session }: who holds an unbound respondent
// session, for the graffiticode api's C4 submission check only (src/lib/respondent-authority.ts).
//
//   RESPONDENT_AUTHORITY_AUDIENCE  the audience the api's X-Caller-Identity token must carry
//   RESPONDENT_AUTHORITY_CALLERS   comma-separated service accounts allowed
//   FREE_PLAN_UID                  the shared trial uid, never answered as a user principal
//
// Both of the first two are required: without them (the default) the route answers 404. The api
// treats any answer but a 200 with a valid body as "unavailable", temporary and never allowing.
import type { NextApiRequest, NextApiResponse } from "next";
import { OAuth2Client } from "google-auth-library";
import { getFirestore } from "@graffiticode-app/core/utils/db/index";
import { firestoreRespondentRecords, parseRespondentAuthorityConfig, respondentAuthorityAnswer, validSession } from "../../../lib/respondent-authority";
import { CALLER_IDENTITY_HEADER, ServiceCallerRefused, ServiceIdentityUnavailable, verifyServiceIdentity } from "../../../lib/service-identity";

const client = new OAuth2Client();

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "no-store");
  const config = parseRespondentAuthorityConfig(process.env);
  if (!config || "error" in config) {
    if (config && "error" in config) console.error("respondent-authority: not configured:", config.error);
    return res.status(404).json({ error: "Not found" });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  try {
    await verifyServiceIdentity({
      header: req.headers[CALLER_IDENTITY_HEADER],
      audience: config.audience,
      callers: config.callers,
      verifyIdToken: async ({ idToken, audience }) => (await client.verifyIdToken({ idToken, audience })).getPayload(),
    });
  } catch (e) {
    if (e instanceof ServiceCallerRefused) return res.status(403).json({ error: "Forbidden" });
    if (e instanceof ServiceIdentityUnavailable) return res.status(503).json({ error: "Unavailable" });
    throw e;
  }
  const session = req.body?.session;
  if (!validSession(session)) return res.status(400).json({ error: "session is required" });
  try {
    const answer = await respondentAuthorityAnswer({
      session,
      findItems: firestoreRespondentRecords(getFirestore()),
      freePlanUid: process.env.FREE_PLAN_UID || null,
    });
    return res.status(200).json(answer);
  } catch (err) {
    // Never the session itself in logs (privacy contract): it is an item id.
    console.error("respondent-authority: lookup failed", err?.message ?? err);
    return res.status(503).json({ error: "Unavailable" });
  }
}
