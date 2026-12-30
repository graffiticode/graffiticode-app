// I4: a view through a connection, opened through this server's attestation
// (core lib/attested-view.ts). FormIFrame points such a view here, not at the
// api, so its Policy-backed read carries a frontend identity.
import { installationHosts } from "@graffiticode-app/core/profile/runtime";
import { attestedFormRedirect } from "@graffiticode-app/core/lib/attested-view";
import { relayOrigin } from "@graffiticode-app/core/lib/relay-origin";
import { newCorrelationKey, RELAY_ID_HEADER } from "@graffiticode-app/core/lib/relay-correlation";

export default async function handler(req, res) {
  // B1 correlation (core lib/relay-correlation.ts): a fresh relay key on every
  // answer, refusals included; evidence only. None if one can't be made.
  const relay = newCorrelationKey();
  if (relay) res.setHeader(RELAY_ID_HEADER, relay);
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).end();
    return;
  }
  try {
    const answer = await attestedFormRedirect({
      query: req.query,
      // This console's public origin, or this revision's own tag when the
      // request reached it there (core lib/relay-origin.ts).
      consoleUrl: relayOrigin({ canonical: installationHosts().console, requestHost: req.headers.host }),
      authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
      correlation: { relay },
    });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ status: "error", error: { code: 502, message: "the view could not be opened" }, data: null });
  }
}
