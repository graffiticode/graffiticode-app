// I4: a view through a connection, opened through this server's attestation
// (core lib/attested-view.ts). FormIFrame points such a view here, not at the
// api, so its Policy-backed read carries a frontend identity.
import { installationHosts } from "@graffiticode-app/core/profile/runtime";
import { attestedFormRedirect } from "@graffiticode-app/core/lib/attested-view";
import { relayOrigin } from "@graffiticode-app/core/lib/relay-origin";

export default async function handler(req, res) {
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
    });
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    res.status(answer.status).send(answer.body);
  } catch {
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ status: "error", error: { code: 502, message: "the view could not be opened" }, data: null });
  }
}
