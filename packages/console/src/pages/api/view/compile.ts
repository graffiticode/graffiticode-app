// I4: a preview's recompile after an edit, through this server's attestation
// (core lib/attested-view.ts). The View, on the language's origin, posts here
// when it was opened through /api/view/form (l0000-view >= 0.6.2).
import { attestedCompile, ATTESTED_COMPILE_CORS, ATTESTED_COMPILE_LIMIT_BYTES } from "@graffiticode-app/core/lib/attested-view";
import { readBoundedRequest, refuseOversized } from "../../../lib/server/bounded-body";

// The body is read raw, and only up to the limit (lib/server/bounded-body.ts),
// so its size is checked before it is parsed, or even fully read.
export const config = { api: { bodyParser: false } };

export default async function handler(req, res) {
  for (const [name, value] of Object.entries(ATTESTED_COMPILE_CORS)) res.setHeader(name, value);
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
    const rawBody = await readBoundedRequest(req, ATTESTED_COMPILE_LIMIT_BYTES);
    if (rawBody === null) {
      refuseOversized(req, res, "the recompile is too large");
      return;
    }
    const header = name => (typeof req.headers[name] === "string" ? req.headers[name] : undefined);
    const answer = await attestedCompile({
      rawBody,
      contentType: header("content-type"),
      authorization: header("authorization"),
      storageType: header("x-graffiticode-storage-type"),
    });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.status(502).json({ status: "error", error: { code: 502, message: "the recompile could not be sent" }, data: null });
  }
}
