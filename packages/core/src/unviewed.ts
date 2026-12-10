// Unviewed items: content the console hasn't shown yet.
//
// An item is unviewed when content reached it from outside the console (an MCP or
// OpenAPI create or revision, a share, a claim) and the console has not yet
// displayed that revision. The console shows a dot for it in the items list, the
// nav bar and the language selector, and clears it by acknowledging the revision it
// displayed (acknowledgeItemViewed in items.ts).
//
// The flag is a boolean, not a viewedAt timestamp, so one equality query can list the
// languages that have unviewed items. A missing field means viewed: items written
// before this existed need no backfill.
//
// Who wrote is the write's `origin`, passed by each transport, and never the item's
// `client` tag. The tag is a filter label: the console's New Item copies the active
// filter into it, and copies inherit their source's tag.

export const UNVIEWED_FIELD = "unviewed";

export type WriteOrigin = "external";

export const isExternalOrigin = (origin: unknown): origin is WriteOrigin => origin === "external";

// GraphQL and other transports receive origin as a string. Anything but "external"
// is treated as a console write.
export const parseWriteOrigin = (origin: unknown): WriteOrigin | undefined =>
  isExternalOrigin(origin) ? origin : undefined;

// Whether a copy for another holder (share, claim) will have content to show: a task, or
// the program getItems/getItem re-post under the holder's uid. A copy without either (a
// failed generation) is never listed, so it must not count as unviewed.
export const isRenderableCopy = (source: any) =>
  (typeof source?.taskId === "string" && source.taskId !== "") || (source?.code !== undefined && source?.code !== null);
