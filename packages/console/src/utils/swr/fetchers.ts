import bent from "bent";
import { parseModelInspection, type ModelInspectionResult } from "../../lib/model-inspection";
import { GraphQLClient, gql } from 'graphql-request';
import { currentDataJsonOf } from '../../lib/chat-context';
import { postApiCompile } from "@graffiticode-app/core/lib/api";

const buildRequestClient = async ({ token }) => {
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  return client;
};

export const compile = async ({ user, id, data = {}, buildLayerCount = 0 }: { user: any; id: string; data?: any; buildLayerCount?: number }) => {
  try {
    // Preserve the head segment plus any build-time state layers
    // (planner-built upstreams). Runtime form state is the trailing
    // segment that gets stripped/replaced on each compile.
    const keep = 1 + Math.max(0, buildLayerCount);
    const segments = id.split("+");
    const hasFormData = Object.keys(data).length > 0;
    // When there's runtime formData, drop any trailing runtime-state
    // segment so the api server reposts the new state cleanly.
    // Otherwise preserve the full chain so a standalone compile uses
    // the build-time layers as `data`.
    const sliceTo = hasFormData ? Math.min(keep, segments.length) : segments.length;
    id = segments.slice(0, sliceTo).join("+");
    const accessToken = await user.getToken();
    const resp = await postApiCompile({ accessToken, id, data });
    return resp;
  } catch (x) {
    console.log(
      "swr/compile",
      "Error " + x.stack,
    );
  }
};

// The connection each connectable language's saves write through (system-wide
// per user), with the candidates it can be chosen from.
const CURRENT_CONNECTION_FIELDS = `
  lang backend connectionId explicit
  candidates { connectionId backend status label shared permissions { lang fn } expiresAt }
`;

export const loadCurrentConnections = async ({ user }: { user: any }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const query = gql`
    query currentConnections {
      currentConnections { ${CURRENT_CONNECTION_FIELDS} }
    }
  `;
  return client.request(query).then((data: any) => data.currentConnections);
};

// connectionId null clears the explicit choice (a sole candidate is then used).
export const setCurrentConnection = async ({ user, lang, connectionId }: { user: any; lang: string; connectionId: string | null }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const mutation = gql`
    mutation setCurrentConnection($lang: String!, $connectionId: String) {
      setCurrentConnection(lang: $lang, connectionId: $connectionId) { ${CURRENT_CONNECTION_FIELDS} }
    }
  `;
  return client.request(mutation, { lang, connectionId }).then((data: any) => data.setCurrentConnection);
};

// Every lastWrite this client reads, so each query asks for the same fields.
// `outcome` (error handling step 4b): the command's recorded outcome, which,
// not the message, tells a partial save from a pending one.
export const LAST_WRITE_SELECTION = "lastWrite { taskId connectionId status message at confirmed checkable reconcile { verdict text at } reason recovery { action operation } outcome }";

const ITEM_CONNECTION_FIELDS = `
  id taskId connectionId publicationId publicationConnectionId publishedTaskId
  ${LAST_WRITE_SELECTION}
`;

// Writes the item's current version through the current connection again,
// under the same idempotency key as its save: never a second write.
export const retryItemWrite = async ({ user, id }: { user: any; id: string }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const mutation = gql`
    mutation retryItemWrite($id: String!) {
      retryItemWrite(id: $id) { ${ITEM_CONNECTION_FIELDS} }
    }
  `;
  return client.request(mutation, { id }).then((data: any) => data.retryItemWrite);
};

// Checks an uncertain or partial save against the item bank (capability W5):
// never writes, and confirms the save if every record carries its mark.
export const reconcileItemWrite = async ({ user, id }: { user: any; id: string }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const mutation = gql`
    mutation reconcileItemWrite($id: String!) {
      reconcileItemWrite(id: $id) { ${ITEM_CONNECTION_FIELDS} }
    }
  `;
  return client.request(mutation, { id }).then((data: any) => data.reconcileItemWrite);
};

// Compiles the item's current version again instead of using the cached
// result. Through a connection, it writes again (a fresh idempotency key).
export const recompileItem = async ({ user, id }: { user: any; id: string }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const mutation = gql`
    mutation recompileItem($id: String!) {
      recompileItem(id: $id) { ${ITEM_CONNECTION_FIELDS} }
    }
  `;
  return client.request(mutation, { id }).then((data: any) => data.recompileItem);
};

export const republishItem = async ({ user, id }: { user: any; id: string }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const mutation = gql`
    mutation republishItem($id: String!) {
      republishItem(id: $id) { ${ITEM_CONNECTION_FIELDS} }
    }
  `;
  return client.request(mutation, { id }).then((data: any) => data.republishItem);
};

// Connection management (delegated API permissions). The credential goes to
// policy, which passes it once to the broker; it is never returned.
const connectionMutation = async (user: any, mutation: string, variables: any, field: string) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  return client.request(mutation, variables).then((data: any) => data[field]);
};

export const createConnection = ({ user, backend, label, key, secret }: { user: any; backend: string; label?: string | null; key: string; secret: string }) =>
  connectionMutation(user, gql`
    mutation createConnection($backend: String!, $label: String, $key: String!, $secret: String!) {
      createConnection(backend: $backend, label: $label, key: $key, secret: $secret) { connectionId backend status label }
    }
  `, { backend, label: label || null, key, secret }, "createConnection");

export const rotateConnection = ({ user, connectionId, key, secret }: { user: any; connectionId: string; key: string; secret: string }) =>
  connectionMutation(user, gql`
    mutation rotateConnection($connectionId: String!, $key: String!, $secret: String!) {
      rotateConnection(connectionId: $connectionId, key: $key, secret: $secret)
    }
  `, { connectionId, key, secret }, "rotateConnection");

export const disableConnection = ({ user, connectionId }: { user: any; connectionId: string }) =>
  connectionMutation(user, gql`
    mutation disableConnection($connectionId: String!) { disableConnection(connectionId: $connectionId) }
  `, { connectionId }, "disableConnection");

export const deleteConnection = ({ user, connectionId }: { user: any; connectionId: string }) =>
  connectionMutation(user, gql`
    mutation deleteConnection($connectionId: String!) { deleteConnection(connectionId: $connectionId) }
  `, { connectionId }, "deleteConnection");

export type Permission = { lang: string; fn: string };
export type GrantAccess = { permissions: Permission[]; expiresAt?: string | null };
const accessVars = ({ permissions, expiresAt }: GrantAccess) => ({ permissions, expiresAt: expiresAt || null });

// Names the recipient by email or by account ID: pass exactly one.
export const shareConnection = ({ user, connectionId, email = null, accountId = null, ...access }: { user: any; connectionId: string; email?: string | null; accountId?: string | null } & GrantAccess) =>
  connectionMutation(user, gql`
    mutation shareConnection($connectionId: String!, $email: String, $accountId: String, $permissions: [PermissionInput!]!, $expiresAt: String) {
      shareConnection(connectionId: $connectionId, email: $email, accountId: $accountId, permissions: $permissions, expiresAt: $expiresAt)
    }
  `, { connectionId, email, accountId, ...accessVars(access) }, "shareConnection");

export const updateConnectionGrant = ({ user, connectionId, grantId, ...access }: { user: any; connectionId: string; grantId: string } & GrantAccess) =>
  connectionMutation(user, gql`
    mutation updateConnectionGrant($connectionId: String!, $grantId: String!, $permissions: [PermissionInput!]!, $expiresAt: String) {
      updateConnectionGrant(connectionId: $connectionId, grantId: $grantId, permissions: $permissions, expiresAt: $expiresAt)
    }
  `, { connectionId, grantId, ...accessVars(access) }, "updateConnectionGrant");

export const revokeConnectionGrant = ({ user, connectionId, grantId }: { user: any; connectionId: string; grantId: string }) =>
  connectionMutation(user, gql`
    mutation revokeConnectionGrant($connectionId: String!, $grantId: String!) {
      revokeConnectionGrant(connectionId: $connectionId, grantId: $grantId)
    }
  `, { connectionId, grantId }, "revokeConnectionGrant");

export const leaveSharedConnection = ({ user, connectionId }: { user: any; connectionId: string }) =>
  connectionMutation(user, gql`
    mutation leaveSharedConnection($connectionId: String!) { leaveSharedConnection(connectionId: $connectionId) }
  `, { connectionId }, "leaveSharedConnection");

export const loadConnectionGrants = async ({ user, connectionId }: { user: any; connectionId: string }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const query = gql`
    query connectionGrants($connectionId: String!) {
      connectionGrants(connectionId: $connectionId) { grantId recipient pending permissions { lang fn } expiresAt createdAt }
    }
  `;
  return client.request(query, { connectionId }).then((data: any) => data.connectionGrants);
};

export const loadShareableFunctions = async ({ user, connectionId }: { user: any; connectionId: string }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const query = gql`
    query shareableFunctions($connectionId: String!) {
      shareableFunctions(connectionId: $connectionId) { lang fn kind }
    }
  `;
  return client.request(query, { connectionId }).then((data: any) => data.shareableFunctions);
};

export const loadConnectionFunctions = async ({ user, connectionId }: { user: any; connectionId: string }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const query = gql`
    query connectionFunctions($connectionId: String!) {
      connectionFunctions(connectionId: $connectionId) { lang fn kind implicit delegable }
    }
  `;
  return client.request(query, { connectionId }).then((data: any) => data.connectionFunctions);
};

// null: everything.
export const setOwnerPermissions = ({ user, connectionId, permissions }: { user: any; connectionId: string; permissions: Permission[] | null }) =>
  connectionMutation(user, gql`
    mutation setOwnerPermissions($connectionId: String!, $permissions: [PermissionInput!]) {
      setOwnerPermissions(connectionId: $connectionId, permissions: $permissions)
    }
  `, { connectionId, permissions }, "setOwnerPermissions");

export const loadConnections = async ({ user }: { user: any }) => {
  const client = await buildRequestClient({ token: await user.getToken() });
  const query = gql`
    query connections {
      connections { connectionId backend status label system shared permissions { lang fn } expiresAt sharedBy { name shortId } ownerPermissions { lang fn } }
    }
  `;
  return client.request(query).then((data: any) => data.connections);
};

export const parse = async ({ user, lang, src, itemId }: { user: any; lang: string; src: string; itemId?: string }) => {
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query parse($lang: String!, $src: String!, $itemId: String) {
      parse(lang: $lang, src: $src, itemId: $itemId) {
        code
        errors { message from to }
      }
    }
  `;
  return client.request(query, { lang, src, itemId }).then(data => data.parse);
};

export const postTask = async ({ user, lang, code, item }: { user: any, lang: string, code: string, item?: string }) => {
  const query = gql`
    mutation post ($lang: String!, $code: String!, $ephemeral: Boolean!, $item: String) {
      postTask(lang: $lang, code: $code, ephemeral: $ephemeral, item: $item)
    }
  `;
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const ephemeral = true;
  return client.request(query, { lang, code, ephemeral, item }).then(data => data.postTask);
};



export const loadTasks = async ({ user, lang, mark }) => {
  // console.log(
  //   "loadTasks()",
  // );
  if (!user) {
    return {};
  }
  const token = await user.getToken();
  //const request = buildRequestClient({ token });
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query get($lang: String!, $mark: Int!) {
      tasks(lang: $lang, mark: $mark) {
        id
        lang,
        src
        help
        isPublic
        created
        name
        mark
      }
    }
  `;
  return client.request(query, { lang, mark }).then(data => data.tasks);
};

export const getData = async ({ user, id, connectionId = null }: { user: any; id: string; connectionId?: string | null }) => {
  // console.log(
  //   "getData()",
  //   "id=" + id,
  // );
  if (!user) {
    return {};
  }

  // Removed unused data parameter and associated logic that was causing issues
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query get($id: String!, $connectionId: String) {
      data(id: $id, connectionId: $connectionId)
    }
  `;
  return client.request(query, { id, connectionId }).then((data: any) => JSON.parse(data.data));
};

// One stage of a chain's compiler model (console Model tab, plan PR C). A
// failed request rejects (a GraphQL error with the public fields), and so does
// a payload that can't be parsed; diagnostics are an answer, never a failure.
export const getModel = async ({ user, id, stage = 0 }: { user: any; id: string; stage?: number }): Promise<ModelInspectionResult> => {
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query getModel($id: String!, $stage: Int) {
      model(id: $id, stage: $stage) {
        available reason lang taskId stage stageCount kind revision digest modelJson diagnosticsJson
      }
    }
  `;
  const res: any = await client.request(query, { id, stage });
  return parseModelInspection(res.model);
};

export const getSpec = async ({ user, id }) => {
  if (!user || !id) {
    return null;
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query getSpec($id: String!) {
      spec(id: $id) {
        spec
        lang
        itemId
        coverage { checked missing }
      }
    }
  `;
  return client.request(query, { id }).then(data => data.spec);
};

export const countTasks = async ({ user, langs, mark }) => {
  // console.log(
  //   "countTasks()",
  // );
  if (!user) {
    return {};
  }
  const token = await user.getToken();
  const groups = await Promise.all(langs.map(lang => {
    return loadTasks({user, lang: lang.name.slice(1), mark});
  }));
  const counts = {};
  groups.forEach((group, index) => {
    counts[langs[index].name] = group.length;
  });
  return counts;
};

// The names of the user's items in a language (optionally one mark), without
// loading the items themselves.
export const loadItemNames = async ({ user, lang, mark = null }: { user: any; lang: string; mark?: number | null }): Promise<string[]> => {
  if (!user) {
    return [];
  }
  const client = await buildRequestClient({ token: await user.getToken() });
  const query = gql`
    query itemNames($lang: String!, $mark: Int) {
      itemNames(lang: $lang, mark: $mark)
    }
  `;
  return client.request(query, { lang, mark }).then((data: any) => data.itemNames);
};

export const countItems = async ({ user, langs }) => {
  if (!user) {
    return {};
  }
  // One aggregate request for every language, counted server-side across all
  // surfaces (console/mcp/front) with mark 5 (black) excluded. Listing each
  // language's items to count them stalled the server on every Tools load.
  const client = await buildRequestClient({ token: await user.getToken() });
  const query = gql`
    query itemCounts($langs: [String!]!) {
      itemCounts(langs: $langs) { lang count }
    }
  `;
  const ids = langs.map(lang => lang.name.slice(1));
  const rows = await client.request(query, { langs: ids }).then((data: any) => data.itemCounts);
  const counts = {};
  rows.forEach((row, index) => {
    counts[langs[index].name] = row.count;
  });
  return counts;
};

export const loadTaskVersions = async ({ user, lang, client: clientId, itemId, limit, startAfter }: { user: any; lang: string; client?: string; itemId?: string; limit?: number; startAfter?: string }) => {
  if (!user) {
    return [];
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query loadTaskVersions($lang: String!, $client: String, $itemId: String, $limit: Int, $startAfter: String) {
      taskVersions(lang: $lang, client: $client, itemId: $itemId, limit: $limit, startAfter: $startAfter) {
        id
        itemId
        taskId
        lang
        langs
        name
        mark
        client
        source
        label
        createdAt
      }
    }
  `;
  // startAfter is the createdAt of the last row seen (epoch ms as a string), not a doc id.
  return client.request(query, { lang, client: clientId, itemId, limit, startAfter }).then(data => data.taskVersions);
};

export const getAccessToken = async ({ user }) => {
  if (!user) {
    return null;
  }
  return await user.getToken();
};

export const loadGraphiQL = async ({ user }) => {
  if (!user) {
    return {};
  }
  const token = await user.getToken();
  //const request = buildRequestClient({ token });
  const headers = {
    authorization: token,
    accept: "text/html",
  };
  const get = bent(location.origin, "GET", "string");
  const data = await get("/api", null, headers);
  return data.replace(/\n/g, "").slice(15);
};

/**
 * Generate code using the GraphQL API
 *
 * @param {Object} params - Parameters for code generation
 * @param {string} params.prompt - The code description or requirements
 * @param {string} [params.language] - Optional target programming language
 * @param {Object} [params.options] - Additional generation options
 * @returns {Promise<Object>} - Generated code and metadata
 */
export const loadItems = async ({ user, lang, mark, client: clientId }) => {
  if (!user) {
    return [];
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query loadItems($lang: String!, $mark: Int, $client: String) {
      items(lang: $lang, mark: $mark, client: $client) {
        id
        name
        taskId
        lang
        mark
        help
        isPublic
        created
        updated
        sharedWith
        sharedFrom
        client
        upstreamLangs
        connectionId
        publicationId
        publicationConnectionId
        publishedTaskId
        contentRevision
        unmarkSeq
        ${LAST_WRITE_SELECTION}
      }
    }
  `;
  return client.request(query, { lang, mark, client: clientId }).then(data => data.items);
};

export const loadItemClientTags = async ({ user, lang }) => {
  if (!user) return [];
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query loadItemClientTags($lang: String!) {
      itemClientTags(lang: $lang)
    }
  `;
  return client.request(query, { lang }).then(data => data.itemClientTags || []);
};

export const createItem = async ({ user, lang, name, taskId, mark, help, isPublic, client: clientId, upstreamLangs, sourceItemId }: { user: any; lang: string; name?: string; taskId?: string; mark?: number; help?: string; isPublic?: boolean; client?: string; upstreamLangs?: string[]; sourceItemId?: string }) => {
  if (!user) {
    return null;
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const mutation = gql`
    mutation createItem($lang: String!, $name: String, $taskId: String, $mark: Int, $help: String, $isPublic: Boolean, $client: String, $upstreamLangs: [String!], $sourceItemId: String) {
      createItem(lang: $lang, name: $name, taskId: $taskId, mark: $mark, help: $help, isPublic: $isPublic, client: $client, upstreamLangs: $upstreamLangs, sourceItemId: $sourceItemId) {
        id
        name
        taskId
        lang
        mark
        help
        isPublic
        created
        updated
        client
        upstreamLangs
        connectionId
        contentRevision
        unmarkSeq
        ${LAST_WRITE_SELECTION}
      }
    }
  `;
  return client.request(mutation, { lang, name, taskId, mark, help, isPublic, client: clientId, upstreamLangs, sourceItemId }).then(data => data.createItem);
};

// `clientSaveId`/`baseRevision`: the gallery's conditional save
// (lib/save-queue.ts). A refused one rejects with a GraphQL error whose extensions carry
// conflictReason "stale-revision" (and currentRevision) or "generation_in_progress".
export const updateItem = async ({ user, id, name, taskId, mark, help, isPublic, client: clientId, upstreamLangs, source, label, clientSaveId, baseRevision }: { user: any; id: string; name?: string; taskId?: string; mark?: number; help?: string; isPublic?: boolean; client?: string; upstreamLangs?: string[]; source?: string; label?: string; clientSaveId?: string; baseRevision?: number }) => {
  if (!user) {
    return null;
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const mutation = gql`
    mutation updateItem($id: String!, $name: String, $taskId: String, $mark: Int, $help: String, $isPublic: Boolean, $client: String, $upstreamLangs: [String!], $source: String, $label: String, $clientSaveId: String, $baseRevision: Int) {
      updateItem(id: $id, name: $name, taskId: $taskId, mark: $mark, help: $help, isPublic: $isPublic, client: $client, upstreamLangs: $upstreamLangs, source: $source, label: $label, clientSaveId: $clientSaveId, baseRevision: $baseRevision) {
        id
        name
        taskId
        lang
        mark
        help
        isPublic
        created
        updated
        client
        upstreamLangs
        connectionId
        publicationId
        publicationConnectionId
        publishedTaskId
        contentRevision
        unmarkSeq
        savedRevision
        savedTaskId
        savedUpdated
        headRevision
        headTaskId
        ${LAST_WRITE_SELECTION}
      }
    }
  `;
  return client.request(mutation, { id, name, taskId, mark, help, isPublic, client: clientId, upstreamLangs, source, label, clientSaveId, baseRevision }).then(data => data.updateItem);
};

export const shareItem = async ({ user, itemId, targetUserId }) => {
  if (!user) {
    return null;
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const mutation = gql`
    mutation shareItem($itemId: String!, $targetUserId: String!) {
      shareItem(itemId: $itemId, targetUserId: $targetUserId) {
        success
        message
        newItemId
      }
    }
  `;
  return client.request(mutation, { itemId, targetUserId }).then(data => data.shareItem);
};

export const getTask = async ({ user, id }) => {
  if (!user || !id) {
    return null;
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query getTask($id: String!) {
      task(id: $id) {
        id
        lang
        langs
        code
        src
      }
    }
  `;
  return client.request(query, { id }).then(data => data.task);
};

export const getTaskLangs = async ({ user, id }) => {
  if (!user || !id) {
    return null;
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query getTaskLangs($id: String!) {
      task(id: $id) {
        id
        lang
        langs
      }
    }
  `;
  return client.request(query, { id }).then(data => data.task);
};

export const getItem = async ({ user, id }) => {
  if (!user || !id) {
    return null;
  }
  const token = await user.getToken();
  const client = new GraphQLClient("/api", {
    headers: {
      "X-GC-Marks": "1",
      authorization: token,
    }
  });
  const query = gql`
    query getItem($id: String!) {
      item(id: $id) {
        id
        name
        taskId
        lang
        mark
        help
        isPublic
        created
        updated
        client
        upstreamLangs
        contentRevision
        unmarkSeq
      }
    }
  `;
  return client.request(query, { id }).then(data => data.item);
};

export const generateCode = async ({ user, prompt, language, options, currentSrc, currentData = null, currentDataOrigin = undefined, conversationSummary = null, itemId = undefined }) => {
  if (!user) {
    return {};
  }
  const token = await user.getToken();

  // What the current code compiles to (lib/chat-context.ts): any JSON value,
  // sent only on an EDIT, since a fresh create has no current code to describe.
  const currentDataJson = currentDataJsonOf(currentSrc, currentData);

  // /api/generate rather than the GraphQL mutation: a long generation outlasts Cloudflare's
  // 100 s limit, and that endpoint keeps the connection alive until the result is ready (see
  // src/lib/keepalive-json.ts). Same inputs and the same result shape as generateCode.
  let response: Response;
  try {
    response = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json", authorization: token },
      body: JSON.stringify({
        prompt,
        language,
        options,
        currentSrc,
        currentData: currentDataJson,
        // Its origin, only beside data that is sent.
        currentDataOrigin: currentDataJson === null ? undefined : currentDataOrigin,
        conversationSummary,
        itemId,
      }),
    });
  } catch (error) {
    console.error("Error in generateCode fetcher:", error);
    throw new Error(`Failed to generate code: ${error.message}`);
  }
  const text = await response.text();
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(`Failed to generate code: unexpected response (${response.status})`);
  }
  if (!response.ok) {
    throw new Error(`Failed to generate code: ${result?.message || result?.error || response.status}`);
  }
  return result;
};

const FORM_ORIGIN_TIMEOUT_MS = 10_000;

// GET /form/origin (graffiticode api): the origin GET /form redirects this
// view to, i.e. the only origin the preview's form messages may come from.
// Same parameters and credentials as the form URL. Anything but a well-formed
// origin is a failure: State then inspects nothing for that iframe.
export const getFormOrigin = async ({ apiHost, accessToken, id, lang, connectionId }: {
  apiHost: string;
  accessToken?: string | null;
  id: string;
  lang: string;
  connectionId?: string | null;
}): Promise<string> => {
  const params = new URLSearchParams({ id, lang });
  if (connectionId) params.set("connection", connectionId);
  const res = await fetch(`${apiHost}/form/origin?${params.toString()}`, {
    headers: accessToken ? { Authorization: accessToken } : {},
    cache: "no-store",
    // The form waits for this answer: never indefinitely.
    signal: AbortSignal.timeout(FORM_ORIGIN_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`form origin request failed (${res.status})`);
  const body = await res.json();
  const origin = body?.data?.origin;
  if (typeof origin !== "string") throw new Error("form origin response named no origin");
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error("form origin response named a malformed origin");
  }
  if (parsed.origin !== origin || !/^https?:$/.test(parsed.protocol)) {
    throw new Error("form origin response named a malformed origin");
  }
  return origin;
};

// L0189 frames for the preview's frame host (lib/software-frames-host.ts).
// `record` and `data` travel as JSON strings.
const frameClient = async (user: any) => new GraphQLClient("/api", { headers: { authorization: await user.getToken() } });
export const loadSoftwareFrames = async ({ user, itemId }: { user: any; itemId: string }) => {
  const client = await frameClient(user);
  const r: any = await client.request(gql`query($itemId: String!) { softwareFrames(itemId: $itemId) { frameId viewId displayVersion state displayedTaskId record } }`, { itemId });
  return r.softwareFrames.map(({ record, ...f }: any) => {
    const x = JSON.parse(record);
    return { ...f, ack: x.ack ?? null, location: x.location ?? null, overrides: x.overrides ?? {}, pins: x.pins ?? {}, baseline: x.baseline ?? null };
  });
};
export const loadSoftwareAcceptance = async ({ user, itemId }: { user: any; itemId: string }) => {
  const client = await frameClient(user);
  const r: any = await client.request(gql`query($itemId: String!) { softwareAcceptance(itemId: $itemId) { seq taskId at } }`, { itemId });
  return r.softwareAcceptance;
};
export const getSoftwareFrame = async ({ user, itemId, frameId }: { user: any; itemId: string; frameId: string }) => {
  const client = await frameClient(user);
  const r: any = await client.request(gql`query($itemId: String!, $frameId: String!) { softwareFrame(itemId: $itemId, frameId: $frameId) { viewId taskId displayVersion state data error } }`, { itemId, frameId });
  const f = r.softwareFrame;
  return { ...f, data: f.data === null ? null : JSON.parse(f.data) };
};
export const setSoftwareFrameSettings = async ({ user, itemId, frameId, settings }: { user: any; itemId: string; frameId: string; settings: Record<string, unknown> }) => {
  const client = await frameClient(user);
  return client.request(gql`mutation($itemId: String!, $frameId: String!, $settings: String!) { setSoftwareFrame(itemId: $itemId, frameId: $frameId, settings: $settings) { frameId } }`, { itemId, frameId, settings: JSON.stringify(settings) });
};
