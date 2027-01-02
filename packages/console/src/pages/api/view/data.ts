// I4: the data of a view through a connection, read through this server's
// attestation (core lib/attested-view.ts). The View, on the language's origin,
// loads it from the URL /api/view/form gave it.
import { attestedData, ATTESTED_VIEW_CORS } from "@graffiticode-app/core/lib/attested-view";
import { newCorrelationKey, RELAY_ID_HEADER } from "@graffiticode-app/core/lib/relay-correlation";

export default async function handler(req, res) {
  // B1 correlation (core lib/relay-correlation.ts): a fresh relay key on every
  // answer, refusals included; evidence only. None if one can't be made.
  const relay = newCorrelationKey();
  if (relay) res.setHeader(RELAY_ID_HEADER, relay);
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
  try {
    const answer = await attestedData({
      query: req.query,
      authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      correlation: { relay },
    });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ status: "error", error: { code: 502, message: "the view's data could not be read" }, data: null });
  }
}
