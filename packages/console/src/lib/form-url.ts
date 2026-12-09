// The URL a preview iframe opens for a task's form view.
//
// Every preview opens through this console's attesting relay (core
// lib/attested-view.ts), same origin, so no service token ever reaches the
// browser. A browser has no service identity, and once the api runs strict
// (I6) a request without one gets nothing from Policy: no read through a
// connection, no system-signed (L0176) preview, on its first load or any
// recompile after an edit. Through the relay, the View (l0000-view >= 0.6.2)
// loads and recompiles through the console, attested as Graffiticode's.
//
// Whether it attests is the server's decision, per request: with
// GC_API_ATTESTATION off the relay redirects straight to the api's own /form
// with this same query, and the View loads, recompiles and signs at the api
// as before the relay, with the api's own data URL (generation and
// generations included). The browser needs no flag.
//
// Browser code: it names the relay's path itself rather than import core's
// server module (form-url.test.ts checks the two agree).
export const ATTESTED_VIEW_FORM_PATH = "/api/view/form";

export function formViewUrl({ accessToken, lang, id, origin, connectionId = null }: {
  accessToken?: string | null;
  lang: string;
  id: string;
  origin?: string | null;
  connectionId?: string | null;
}): string {
  if (!id) return "";
  const params = new URLSearchParams();
  params.set("lang", lang);
  params.set("id", id);
  if (accessToken) params.set("access_token", accessToken);
  if (origin) params.set("origin", origin);
  // Through a connection, the view shows the item's stored result for it.
  if (connectionId) params.set("connection", connectionId);
  return `${ATTESTED_VIEW_FORM_PATH}?${params.toString()}`;
}
