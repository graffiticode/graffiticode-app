// The URL a preview iframe opens for a task's form view.
//
// A view through a connection reads the user's stored result through Policy,
// which, once the api runs strict (I6), only a request carrying a frontend's
// identity may do; a browser has none. Such a view opens through this
// console's attesting relay (core lib/attested-view.ts), same origin, so no
// service token ever reaches the browser. Every other view is a public read
// and opens on the api as before.
//
// Browser code: it names the relay's path itself rather than import core's
// server module (form-url.test.ts checks the two agree).
export const ATTESTED_VIEW_FORM_PATH = "/api/view/form";

export function formViewUrl({ apiHost, accessToken, lang, id, origin, connectionId = null }: {
  apiHost: string;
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
  if (connectionId) {
    // Through a connection, the view shows the item's stored result for it.
    params.set("connection", connectionId);
    return `${ATTESTED_VIEW_FORM_PATH}?${params.toString()}`;
  }
  return `${apiHost}/form?${params.toString()}`;
}
