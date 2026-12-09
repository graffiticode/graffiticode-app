// GET /api/data/<id>?access_token=: a task's data, for links that read it
// outside a console page.
//
// It used to redirect the browser to the api's /data, unattested: under a
// strict api (I6) an L0176 item's data read that way is never system-signed.
// It now reads the api's /data through this console's attestation, as the
// View's data does (pages/api/view/data.ts, core lib/attested-view.ts): only
// the id and the caller's token pass, and the answer is never cached.
//
// Only while this console attests itself (GC_API_ATTESTATION=on). Off, it
// redirects to the api's /data as it always did.
import { getBaseUrlForApi } from "@graffiticode-app/core/lib/api";
import { attestedData, attestedViewsEnabled, ATTESTED_VIEW_CORS } from "@graffiticode-app/core/lib/attested-view";
import { isNonEmptyString } from "../../../utils";

export default async function handler(req, res) {
  for (const [name, value] of Object.entries(ATTESTED_VIEW_CORS)) res.setHeader(name, value);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET, OPTIONS");
    res.status(405).end();
    return;
  }
  const { access_token, id } = req.query;
  if (!isNonEmptyString(id)) {
    res.setHeader("Cache-Control", "no-store");
    res.status(400).send("must provide a task id");
    return;
  }
  try {
    if (!attestedViewsEnabled()) {
      const qs = new URLSearchParams();
      qs.set("id", id);
      if (isNonEmptyString(access_token)) qs.set("access_token", access_token);
      res.setHeader("Cache-Control", "no-store");
      res.redirect(`${getBaseUrlForApi()}/data?${qs.toString()}`);
      return;
    }
    const answer = await attestedData({
      query: { id, ...(isNonEmptyString(access_token) ? { access_token } : {}) },
      authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
    });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ status: "error", error: { code: 502, message: "the data could not be read" }, data: null });
  }
}
