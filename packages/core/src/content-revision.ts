// An item's content revision: incremented by every write of its program (taskId or code), so
// it changes whenever the program does, whatever the clock says. A lazy re-post commits only
// onto the revision it read (items.ts commitRepostedTask). Absent on an item never revised
// since: 0.

import admin from "firebase-admin";

export const CONTENT_REVISION_FIELD = "contentRevision";
export const nextContentRevision = () => ({ [CONTENT_REVISION_FIELD]: admin.firestore.FieldValue.increment(1) });
