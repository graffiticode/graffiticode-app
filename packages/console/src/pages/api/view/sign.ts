// I4: L0176's Form signing an activity it resolved, through this server's
// attestation (core lib/attested-view.ts attestedSign), to the api's
// stateless POST /preview/sign. The Form posts here when its view was opened
// through /api/view/form (l0176-view sign.ts).
import { attestedSign, ATTESTED_SIGN_CORS, ATTESTED_SIGN_LIMIT_BYTES } from "@graffiticode-app/core/lib/attested-view";
import { readBoundedRequest, refuseOversized } from "../../../lib/server/bounded-body";

// Read raw and only up to the api's own cap (lib/server/bounded-body.ts).
export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  for (const [name, value] of Object.entries(ATTESTED_SIGN_CORS)) res.setHeader(name, value);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).end();
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  try {
    const rawBody = await readBoundedRequest(req, ATTESTED_SIGN_LIMIT_BYTES);
    if (rawBody === null) {
      refuseOversized(req, res, "the activity is too large");
      return;
    }
    const header = name => (typeof req.headers[name] === "string" ? req.headers[name] : undefined);
    const answer = await attestedSign({ rawBody, contentType: header("content-type"), authorization: header("authorization") });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.status(502).json({ status: "error", error: { code: 502, message: "the activity could not be signed" }, data: null });
  }
}
