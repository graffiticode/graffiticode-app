import { makeExecutableSchema } from "@graphql-tools/schema";
import { AuthenticationError, ConnectionRefusedError, type ConnectionRequestKind, ForbiddenError, InvalidInputError, NotFoundError, requireFullAccount } from "@graffiticode-app/core/errors";
import { describeReconcileRefusal, reconcileTarget } from "@graffiticode-app/core/lib/write-errors";
import { generateCodeForRequest } from "@graffiticode-app/core/lib/code-generation/generate-for-request";
import { currentDataOriginOf } from "@graffiticode-app/core/lib/code-generation-service";
import {
  getGraphQLParameters,
  processRequest,
  sendResult,
  shouldRenderGraphiQL,
  renderGraphiQL,
} from "graphql-helix";
import {
  compiles,
  logCompile,
  getTasks,
  getTaskVersions,
  getTask,
  postTask,
  getData,
  createItem,
  updateItem,
  retryItemWrite,
  reconcileItemWrite,
  recompileItem,
  republishItem,
  getItems,
  countItems,
  getItemNames,
  getItem,
  getSpec,
  getItemClientTags,
  shareItem,
  parseCode,
  claimFreePlanSession,
  logClaimEvent,
} from "./resolvers";
import { listCurrentConnections, setCurrentConnection } from "@graffiticode-app/core/lib/current-connection";
import { verifyClaimToken } from "@graffiticode-app/core/lib/claim-token";
import { checkItemCreateAllowed } from "@graffiticode-app/core/lib/usage-service";
import { listLanguages, getLanguageInfo } from "@graffiticode-app/core/languages-info";
import { isSystemAccount, profileName, shortAccountId } from "../../lib/account-lookup";
import {
  listConnections,
  createConnection,
  rotateConnection,
  disableConnection,
  deleteConnection,
  shareConnection,
  updateConnectionGrant,
  listShareableFunctions,
  listConnectionFunctions,
  setOwnerPermissions,
  listConnectionGrants,
  revokeConnectionGrant,
  listSharedConnections,
  leaveSharedConnection,
  claimConnectionGrants,
  PolicyError,
} from "@graffiticode-app/core/lib/policy-client";
import {
  accountExists,
  accountLabel,
  emailShare,
  isAccountId,
  isEmail,
  normalizeAccountId,
  verifiedEmailHashes,
} from "../../lib/connection-sharing";
import { FreePlanError, getFreePlanCredentials } from "@graffiticode-app/core/lib/free-plan-context";
import { admitRequest, authenticate, resolveAuth } from "@graffiticode-app/core/auth";
import { startGeneration } from "@graffiticode-app/core/generation";
import { assertCanAuthor } from "@graffiticode-app/core/access";
import { acknowledgeItemViewed, getUnmarkedLangs, markItemViewed } from "@graffiticode-app/core/items";
import { acknowledgeFrame, setSoftwareFrame, softwareAcceptance, softwareFrame, softwareFrames } from "@graffiticode-app/core/software-frames";

// A JSON-valued GraphQL argument (the schema has no JSON scalar).
function parseJsonArg(value: unknown, name: string) {
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.parse(String(value));
  } catch {
    throw new InvalidInputError(`${name} must be JSON.`, `invalid-${name}`);
  }
}
const frameRecordOut = (f: any) => ({
  frameId: f.frameId, viewId: f.viewId, displayVersion: f.displayVersion, state: f.state,
  displayedTaskId: f.displayedTaskId ?? null, record: JSON.stringify(f),
});
import { GREEN_MARK, UNMARKED_MARK, legacyMark, legacyUnviewed, parseWriteOrigin } from "@graffiticode-app/core/marks";

// Marked/unmarked (core/src/marks.ts). New clients send `X-GC-Marks: 1`. A request
// without it is a client built before mark 6 existed (a console tab that hasn't
// reloaded, an MCP server not yet redeployed): it is served the shape it knows, in
// which an unmarked item reads as green with the `unviewed` flag. Counted, with no
// identifiers, so the bridge can be retired once nothing uses it.
const isLegacyMarks = (ctx) => ctx?.marksProtocol !== "1";
const isUnmarkedItem = (item) => Number(item?.mark) === UNMARKED_MARK;
function noteLegacy(ctx, op: string) {
  if (isLegacyMarks(ctx)) console.log(JSON.stringify({ event: "legacy_marks_client", op }));
}
import { readItemDataOrFail, readItemModel } from "@graffiticode-app/core/tasks";
import { MODEL_INSPECTION_TYPE_DEFS, buildModelResolver } from "../../lib/model-inspection";
import { RespondentSessionRefused, assertProgramSession, respondentSessionForRequest } from "@graffiticode-app/core/respondent-session";
import { withInstallation } from "../../lib/with-installation";

// Policy errors surface as their reason only ("not-owner", "unavailable", …).
// `kind` says whether the request may change anything: a write whose outcome
// is unknown is never offered a retry on its status alone (ConnectionRefusedError).
async function viaPolicy<T>(kind: ConnectionRequestKind, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof PolicyError) {
      throw new ConnectionRefusedError(`Connection request refused: ${err.reason ?? err.status}`, err, kind);
    }
    throw err;
  }
}

// A grant's access from shareConnection/updateConnectionGrant args. Policy
// checks the permissions against the connection's shareable functions.
function grantAccess(args: any) {
  if (!args.permissions?.length) throw new InvalidInputError("Choose at least one function.");
  return {
    permissions: args.permissions.map(({ lang, fn }) => ({ lang, fn })),
    expiresAt: args.expiresAt ?? null,
  };
}

const typeDefs = `
  type Compile {
    id: String!
    timestamp: String!
    status: String!
    lang: String
  }

  # One recorded content state of an item. Pointer-only: taskId addresses the
  # immutable, content-addressed task on api.graffiticode.org.
  type TaskVersion {
    id: String!
    itemId: String!
    taskId: String!
    lang: String!
    langs: [String!]!
    name: String
    mark: Int
    client: String
    source: String
    label: String
    createdAt: String!
  }

  type Task {
    id: String!
    lang: String!
    langs: [String!]
    code: String!
    src: String!
    help: String!
    taskId: String!
    isPublic: Boolean
    created: String
    mark: Int
    name: String
  }

  type Item {
    id: String!
    name: String!
    taskId: String
    lang: String!
    mark: Int
    help: String
    isPublic: Boolean
    created: String!
    updated: String
    sharedWith: [String]
    # The uid of the account that shared this copy, for a shared copy.
    sharedFrom: String
    client: String
    upstreamLangs: [String!]
    task: Task
    generationStatus: String
    generationError: String
    # Error handling 3a: the structured failure beside generationError, for a
    # generation that failed since it was recorded; null otherwise (and for
    # older items, which have only generationError).
    generationFailure: GenerationFailure
    generationStartedAt: String
    # Set while a v2 generation job runs (its absolute deadline); null otherwise.
    # A v2 item is reported failed only from durable state, never by staleness.
    generationDeadlineAt: String
    # Characters written so far by a RUNNING generation; null once terminal.
    generationChars: Int
    # Free-plan only. workspace is a signed handle the client sends back as
    # X-Free-Plan-Session so its next call lands in the same workspace even
    # though its transport session is gone; claimToken addresses that
    # workspace's items for /claim. Both are null for authenticated callers.
    workspace: String
    claimToken: String
    # The current connection for the item's language (delegated API
    # permissions): what its saves write through and what previews show. Not
    # stored on the item. Null when none.
    connectionId: String
    # Its publication while it is public, and the connection that publication
    # was made through (kept when the current connection changes).
    publicationId: String
    publicationConnectionId: String
    # The version the publication shows; older than taskId after an edit,
    # until the item is republished.
    publishedTaskId: String
    # The outcome of the latest write through a connection. For the current
    # version only when lastWrite.taskId equals taskId.
    lastWrite: ItemWrite
    # The item's content revision (0 before its first revision) and unmark count
    # (core/src/marks.ts). Viewing an item never changes its mark.
    contentRevision: Int
    unmarkSeq: Int
    # Legacy (clients without X-GC-Marks: 1): unmarked, in the old shape.
    unviewed: Boolean
    # updateItem with clientSaveId only: what that save committed, and the item's
    # head now (they differ when another writer committed after it). Null on reads.
    savedRevision: Int
    savedTaskId: String
    savedUpdated: String
    headRevision: Int
    headTaskId: String
  }

  # An item's mark state (markItemViewed, kept for shipped consoles).
  type ItemMarkState {
    mark: Int!
    contentRevision: Int!
    unmarkSeq: Int!
  }

  # Ignored: sent by shipped consoles' Keep mine.
  input MarkThroughInput {
    revision: Int!
    unmarkSeq: Int!
  }

  # Legacy: an item's unviewed state after acknowledgeItemViewed.
  type ItemViewedState {
    unviewed: Boolean!
    contentRevision: Int!
  }

  type ItemCount {
    lang: String!
    count: Int!
  }

  type ItemWrite {
    taskId: String!
    connectionId: String
    # "ok", "failed", "skipped" or "none". ok: the write completed. failed:
    # the attempt didn't succeed, and message says why; it may still have
    # written part or all of the version (a partial or uncertain save), so
    # outcome, reason, recovery and checkable say whether it needs
    # inspecting. skipped:
    # the program saves to the item bank but there was no connection to write
    # through (message "no-connection"). none: no external write occurred,
    # because the program has no external effects (a preview); its preview
    # compiled through the connection and succeeded, and its result is viewed
    # through that connection. none is not a failure: no message, reason,
    # recovery or outcome, and not checkable. A later write replaces any of
    # these.
    status: String!
    message: String
    at: String!
    # Set when a check against the item bank confirmed an uncertain or
    # partial save (capability W5), which made it a success.
    confirmed: Boolean
    # Whether this save can be checked against the item bank: uncertain or
    # partial, and made since saves record their key.
    checkable: Boolean
    # The latest check of an uncertain or partial save against the item bank.
    reconcile: ItemWriteCheck
    # Error handling 3a: why a failed write failed, as the api reported it (a
    # registered reason), and what may safely be done next. Recorded on new
    # failed writes only; null for older records and successes.
    reason: String
    recovery: Recovery
    # Error handling step 4b: the command's recorded outcome, on a failed
    # write that ran one: completed, partial, uncertain, failed or pending.
    # It, not the message, tells a partial save from one still running.
    # Null for successes, skips, older records and writes that ran no command.
    outcome: String
  }

  # What may safely be done next (error handling proposal): action is one of
  # retry-same-key, read-existing, reauthenticate, change-connection,
  # edit-source, supply-input, reconcile, repair or none; operation is "read",
  # "write" or null when unknown.
  type Recovery {
    action: String!
    operation: String
  }

  type GenerationFailure {
    # The app's own failure code (credentials_refused, deadline_exceeded, ...).
    code: String!
    retryable: Boolean!
    message: String
    recovery: Recovery
    # The registered reason the code means (error handling 4d), or null when
    # it has none. It decides nothing: retryable and recovery do.
    reason: String
  }

  type ItemWriteCheck {
    # "applied" (confirmed), "unresolved", "too-early", "refused" (a capture
    # refused because its image was unavailable) or "partial" (some refused)
    verdict: String!
    text: String!
    at: String!
  }

  # The connection a language's saves write through, system-wide per user.
  # connectionId is the explicit choice while it is still a candidate, else the
  # sole candidate, else null. explicit: it is the stored choice.
  type CurrentConnection {
    lang: String!
    backend: String!
    connectionId: String
    explicit: Boolean!
    candidates: [Connection!]!
  }

  type GenerationJob {
    itemId: String!
    status: String!
    # The workspace the item actually landed in, as the same sha256 namespace the
    # funnel already logs. NOT a credential — the console only ever accepts a
    # *signed* session token — so it is safe to return and to log. Lets a caller
    # see whether a siblingOf hint was honoured. Null for authenticated callers.
    workspaceNamespace: String
  }

  type GeneratedCode {
    src: String
    taskId: String
    description: String
    changeSummary: String
    language: String
    model: String
    provider: String
    tier: String
    usage: UsageInfo
    errors: [CodeError]
    upstreamLangs: [String!]
  }

  type CodeError {
    message: String!
    from: Int
    to: Int
    # Error handling 3a: the diagnostic's own fields, when it carries them as
    # strings: its code, its registered reason, its category, and how it
    # blocks (severity).
    code: String
    reason: String
    category: String
    severity: String
  }

  type ParseResult {
    code: String
    errors: [CodeError]
  }

  type UsageInfo {
    input_tokens: Int
    output_tokens: Int
  }

  type Language {
    id: String!
    name: String!
    description: String!
    routingHint: String
    domains: [String!]!
  }

  type ReactComponent {
    package: String!
    component: String!
    styleImport: String
  }

  type ExamplePrompt {
    prompt: String!
    produces: String
    notes: String
  }

  type LanguageScope {
    summary: String!
    inScope: [String!]!
    outOfScope: [String!]!
  }

  type LanguageInfo {
    id: String!
    name: String!
    description: String!
    routingHint: String
    domains: [String!]!
    examples: [String!]
    reactComponent: ReactComponent
    specUrl: String!
    authoringGuide: String
    supportedItemTypes: [String!]
    examplePrompts: [ExamplePrompt!]
    usageGuide: String
    scope: LanguageScope
  }

  type CompileAllowedResponse {
    allowed: Boolean!
    reason: String
    currentUsage: Int
    totalAvailable: Int
  }

  # An external-API connection the user owns. Its credential lives only in the
  # credential broker; it is never returned here.
  type Connection {
    connectionId: String!
    backend: String!
    status: String!
    label: String
    # A Graffiticode system connection: it signs previews only and is never
    # used for saves, so it is never a current-connection candidate.
    system: Boolean!
    # True for a connection another account owns and shared with this user;
    # permissions says which (language, function) pairs it allows.
    shared: Boolean!
    permissions: [Permission!]
    expiresAt: String
    # For a shared connection: the account that shared it (profile name, or
    # its short ID when it has none). Null for the caller's own connections.
    sharedBy: SharedBy
    # For the caller's own connections: what they allow themselves through it.
    # Null is everything (and always null for a shared connection).
    ownerPermissions: [Permission!]
  }

  type SharedBy {
    name: String!
    shortId: String!
  }

  # One function in one language, e.g. { lang: "0176", fn: "save-to-itembank" }.
  type Permission {
    lang: String!
    fn: String!
  }

  input PermissionInput {
    lang: String!
    fn: String!
  }

  # A function a grant on a connection can include; kind is sign, read or write.
  type ShareableFunction {
    lang: String!
    fn: String!
    kind: String!
  }

  # A protected function on a connection's backend. The owner's own access may
  # include any of them; a share only the delegable ones. An implicit function
  # (rendering) also comes with any other function in its language.
  type ConnectionFunction {
    lang: String!
    fn: String!
    kind: String!
    implicit: Boolean!
    delegable: Boolean!
  }

  # One person a connection is shared with, as its owner sees it. pending: an
  # email share nobody has claimed yet (every email share starts pending).
  type ConnectionGrant {
    grantId: String!
    recipient: String
    pending: Boolean!
    permissions: [Permission!]!
    expiresAt: String
    createdAt: String!
  }

${MODEL_INSPECTION_TYPE_DEFS}

  type Query {
    checkItemCreateAllowed: CompileAllowedResponse!
    connections: [Connection!]!
    currentConnections: [CurrentConnection!]!
    connectionGrants(connectionId: String!): [ConnectionGrant!]!
    shareableFunctions(connectionId: String!): [ShareableFunction!]!
    connectionFunctions(connectionId: String!): [ConnectionFunction!]!
    parse(lang: String!, src: String!, itemId: String): ParseResult!
    # connectionId: view the caller's stored result through that connection.
    data(id: String!, connectionId: String): String!
    # One stage of a chain's compiler model, never its data (stage 0, the
    # head, by default). A failed request is an error, never diagnostics.
    model(id: String!, stage: Int): ModelInspection!
    compiles(lang: String!, type: String!): [Compile!]
    taskVersions(lang: String!, client: String, itemId: String, limit: Int, startAfter: String): [TaskVersion!]!
    tasks(lang: String!, mark: Int!): [Task!]
    task(id: String!): Task
    items(lang: String!, mark: Int, client: String): [Item!]
    # How many items the caller has in each language (all clients, mark 5
    # excluded), counted without reading the items.
    itemCounts(langs: [String!]!): [ItemCount!]!
    # The names of the caller's items in a language (optionally one mark),
    # read without loading the items.
    itemNames(lang: String!, mark: Int): [String!]!
    # The languages in which the caller has an unmarked item the items list
    # would show (core/src/marks.ts).
    unmarkedLangs: [String!]!
    # Legacy alias of unmarkedLangs, which also counts items still flagged unviewed.
    unviewedLangs: [String!]!
    item(id: String!): Item
    spec(id: String!): ItemSpec!
    itemClientTags(lang: String!): [String!]!
    languages(search: String, domain: String): [Language!]!
    language(id: String!): LanguageInfo
    itemData(id: String!): String!
    # L0189 frames (software-frames.ts). Repairs the item's acceptance and binds the
    # frame if it's new, then the display for exactly the view, task and display
    # version it returns. \`data\` is JSON.
    softwareFrame(itemId: String!, frameId: String!): SoftwareFrame!
    softwareFrames(itemId: String!): [SoftwareFrameRecord!]!
    # The item's acceptance log, newest last (read only).
    softwareAcceptance(itemId: String!): [AcceptedRevision!]!
  }

  type AcceptedRevision {
    seq: Int!
    taskId: String!
    at: Float!
  }

  type SoftwareFrame {
    viewId: String!
    taskId: String
    displayVersion: Int!
    state: String!
    data: String
    error: String
  }

  type FrameAck {
    state: String!
    pinsApplied: Boolean!
  }

  # \`record\` is the frame record as JSON (view, overrides, pins, baseline, ack, location).
  type SoftwareFrameRecord {
    frameId: String!
    viewId: String!
    displayVersion: Int!
    state: String!
    displayedTaskId: String
    record: String!
  }

  type ShareItemResult {
    success: Boolean!
    message: String
    newItemId: String
  }

  type SpecCoverage {
    checked: Int!
    missing: [String!]!
  }

  type ItemSpec {
    spec: String!
    lang: String!
    itemId: String!
    coverage: SpecCoverage!
  }

  type ClaimedItem {
    id: String!
    lang: String!
  }

  # A survey response the claim copied (RESPONDENT_SESSIONS on): "session-kept", or why the
  # copy carries no session ("historical-copy", "sessionless", "unresolved", "not-session-source").
  type ClaimSessionItem {
    id: String!
    sourceId: String!
    disposition: String!
  }

  type ClaimResult {
    transferred: Int!
    sessionNamespace: String!
    items: [ClaimedItem!]!
    sessions: [ClaimSessionItem!]!
  }

  type Mutation {
    # \`pins\` and \`settings\` are JSON (software-frames.ts).
    acknowledgeFrame(itemId: String!, frameId: String!, viewId: String!, taskId: String!, displayVersion: Int!, error: String, fileKey: String, nodeId: String, pins: String): FrameAck!
    setSoftwareFrame(itemId: String!, frameId: String!, settings: String!): SoftwareFrameRecord!
    logCompile(units: Int, id: String!, status: String!, timestamp: String!, data: String!): String!
    postTask(lang: String!, code: String!, ephemeral: Boolean, item: String): String!
    generateCode(prompt: String!, language: String!, options: CodeGenerationOptions, currentSrc: String, currentData: String, currentDataOrigin: String, conversationSummary: ConversationSummaryInput, itemId: String): GeneratedCode!
    startCodeGeneration(itemId: String, siblingOf: String, lang: String!, name: String, client: String, clientKind: String, geoCountry: String, prompt: String!, modification: String!, currentSrc: String, currentData: String, origin: String): GenerationJob!
    # origin: "external" from producers outside the console (the MCP server); the
    # console itself never sends it. See core/src/unviewed.ts.
    createItem(lang: String!, name: String, taskId: String, mark: Int, help: String, isPublic: Boolean, client: String, upstreamLangs: [String!], source: String, label: String, sourceItemId: String, origin: String): Item!
    # clientSaveId/baseRevision: the console's conditional save (idempotent per
    # clientSaveId, refused as conflictReason "stale-revision" when the item is no
    # longer at baseRevision). markThrough and clearUnviewedThrough are ignored
    # (shipped consoles send them). An autosave (clientSaveId, or help
    # with mark) carries content only: name, mark, isPublic and client are ignored.
    updateItem(id: String!, name: String, taskId: String, mark: Int, help: String, isPublic: Boolean, client: String, upstreamLangs: [String!], source: String, label: String, origin: String, clientSaveId: String, baseRevision: Int, markThrough: MarkThroughInput, clearUnviewedThrough: Int): Item!
    # Shipped consoles report a view: answered with the item's state, nothing written.
    markItemViewed(id: String!, revision: Int!, unmarkSeq: Int!): ItemMarkState!
    # Legacy: the shipped console's acknowledgement. Writes nothing.
    acknowledgeItemViewed(id: String!, revision: Int!): ItemViewedState!
    # Choose the connection a language's saves write through; null clears the
    # choice (a sole candidate is then used automatically).
    setCurrentConnection(lang: String!, connectionId: String): [CurrentConnection!]!
    # Write the item's current version through the current connection again.
    retryItemWrite(id: String!): Item!
    # Check an uncertain or partial save against the item bank (capability
    # W5): confirms it if every record carries the save's mark. Never writes.
    reconcileItemWrite(id: String!): Item!
    # Compile the item's current version again instead of using the cached
    # result. Through a connection it writes again (a fresh idempotency key).
    recompileItem(id: String!): Item!
    # Move a published item's publication to its current version, through the
    # current connection.
    republishItem(id: String!): Item!
    shareItem(itemId: String!, targetUserId: String!): ShareItemResult!
    claimFreePlanSession(token: String!): ClaimResult!
    createConnection(backend: String!, label: String, key: String!, secret: String!): Connection!
    rotateConnection(connectionId: String!, key: String!, secret: String!): Boolean!
    disableConnection(connectionId: String!): Boolean!
    deleteConnection(connectionId: String!): Boolean!
    # Share a connection with a person, named by email or by account ID (exactly
    # one), allowing exactly the functions named. By email it succeeds the same
    # way whether or not the email has an account yet; by account ID the account
    # must exist.
    shareConnection(connectionId: String!, email: String, accountId: String, permissions: [PermissionInput!]!, expiresAt: String): Boolean!
    # Change a grant's functions or end date; the recipient stays.
    updateConnectionGrant(connectionId: String!, grantId: String!, permissions: [PermissionInput!]!, expiresAt: String): Boolean!
    revokeConnectionGrant(connectionId: String!, grantId: String!): Boolean!
    # What the owner allows themselves through their connection; null restores
    # everything. Independent of what they share.
    setOwnerPermissions(connectionId: String!, permissions: [PermissionInput!]): Boolean!
    leaveSharedConnection(connectionId: String!): Boolean!
  }

  # Model selection is deliberately absent. Which model family and tier serve a
  # request is a server decision driven by the language's static priority list
  # (src/lib/model-priority.ts) — see docs/language-routing-and-composition.md.
  # Neither an end user nor a client agent (including MCP) may influence it, so
  # there is no provider/tier/model field here to influence it with.
  input CodeGenerationOptions {
    temperature: Float
    maxTokens: Int
  }

  input ConversationSummaryInput {
    turnCount: Int!
    previousRequests: [String!]!
    previousOutputs: [String]
  }
`;

// Shares made to this user's verified emails become theirs: an email share
// is always pending until its recipient signs in and opens their connections
// (the connections page or an item's). Best effort: a failure only delays it.
const claimPendingShares = async (userToken: string) => {
  const hashes = await verifiedEmailHashes(userToken);
  if (hashes.length) await claimConnectionGrants(userToken, hashes).catch(() => null);
};

const resolvers = {
  Query: {
    checkItemCreateAllowed: async (_, __, ctx) => {
      // Free-plan callers get a real answer now that the trial is metered in
      // items against the trial account's own plan allowance — it used to
      // return an unconditional `allowed: true` because the trial was capped in
      // dollars, in a unit this query couldn't express.
      if (ctx.freePlan) {
        try {
          const { uid } = await resolveAuth(ctx);
          return await checkItemCreateAllowed(uid, { failClosed: true, skipSelfHeal: true, skipSubscriptionRepair: true });
        } catch (error) {
          return { allowed: false, reason: 'Unable to verify item limit' };
        }
      }
      const { token } = ctx;
      if (!token) {
        return { allowed: false, reason: 'Not authenticated' };
      }
      try {
        const { uid } = await authenticate(token);
        return await checkItemCreateAllowed(uid);
      } catch (error) {
        return { allowed: false, reason: 'Authentication failed' };
      }
    },
    parse: async (_, args, ctx) => {
      const { lang, src, itemId } = args;
      // itemId is the one parse-time value. Stored user credentials are retired:
      // external APIs are reached only through a connection.
      // A respondent-bound item folds its own session instead (respondent-session.ts), and
      // the program must carry it; a refusal is reported like a parse error, and saving the
      // result is checked again at commit.
      let session: string | null = null;
      try {
        let auth = null;
        try {
          auth = await resolveAuth(ctx);
        } catch {
          auth = null; // unauthenticated: planned as a new item, and decided again at commit
        }
        session = await respondentSessionForRequest({ auth, itemId, lang });
      } catch (err) {
        if (err instanceof RespondentSessionRefused) return { code: null, errors: [{ message: err.message, from: -1, to: -1 }] };
        throw err;
      }
      const publicValues: Record<string, string> = session ? { itemId: session } : itemId ? { itemId } : {};
      const parsed = await parseCode({ lang, src, publicValues });
      if (session && parsed.code) {
        try {
          assertProgramSession(parsed.code, session);
        } catch (err) {
          if (err instanceof RespondentSessionRefused) return { code: null, errors: [{ message: err.message, from: -1, to: -1 }] };
          throw err;
        }
      }
      return parsed;
    },
    connections: async (_, __, ctx) => {
      if (ctx.freePlan) return [];
      const auth = await resolveAuth(ctx);
      await claimPendingShares(auth.token);
      const [owned, shared] = await viaPolicy("read", () => Promise.all([
        listConnections(auth.token),
        listSharedConnections(auth.token),
      ]));
      // Who shared each one: their profile name (or short ID) — never more.
      const owners = new Map<string, { name: string; shortId: string } | null>();
      await Promise.all([...new Set(shared.map(c => c.ownerUid).filter(Boolean) as string[])].map(async uid => {
        const shortId = shortAccountId(uid);
        const name = await profileName(uid).catch(() => null);
        owners.set(uid, { name: name || shortId, shortId });
      }));
      return [
        ...owned.map(c => ({ ...c, ownerPermissions: c.ownerPermissions ?? null, shared: false, permissions: null, expiresAt: null, sharedBy: null })),
        ...shared.map(c => ({ ...c, ownerPermissions: null, shared: true, sharedBy: (c.ownerUid && owners.get(c.ownerUid)) || null })),
      ];
    },
    currentConnections: async (_, __, ctx) => {
      if (ctx.freePlan) return [];
      const auth = await resolveAuth(ctx);
      await claimPendingShares(auth.token);
      return await viaPolicy("read", () => listCurrentConnections({ auth }));
    },
    connectionGrants: async (_, args, ctx) => {
      if (ctx.freePlan) return [];
      const auth = await resolveAuth(ctx);
      const grants = await viaPolicy("read", () => listConnectionGrants(auth.token, args.connectionId));
      return grants.map(g => ({ ...g, permissions: g.permissions ?? [], recipient: g.recipientLabel }));
    },
    shareableFunctions: async (_, args, ctx) => {
      if (ctx.freePlan) return [];
      const auth = await resolveAuth(ctx);
      return await viaPolicy("read", () => listShareableFunctions(auth.token, args.connectionId));
    },
    connectionFunctions: async (_, args, ctx) => {
      if (ctx.freePlan) return [];
      const auth = await resolveAuth(ctx);
      return await viaPolicy("read", () => listConnectionFunctions(auth.token, args.connectionId));
    },
    data: async (_, args, ctx) => {
      const { id } = args;
      const auth = await resolveAuth(ctx);
      // Error handling 3d: a failed request is a GraphQL error with the public
      // fields, never data: null (which is a successful, empty answer).
      const data = await readItemDataOrFail({ auth, id, connectionId: args.connectionId ?? null });
      return JSON.stringify(data);
    },
    model: buildModelResolver(async ({ ctx, id, stage }) => readItemModel({ auth: await resolveAuth(ctx), id, stage })),
    compiles: async (_, args, ctx) => {
      if (ctx.freePlan) return [];
      const { token } = ctx;
      const { lang, type } = args;
      const { uid, idToken } = await authenticate(token);
      return await compiles({ auth: { uid, token: idToken }, lang, type });
    },
    taskVersions: async (_, args, ctx) => {
      // Browser-only surface (the console requires real sign-in), same as compiles.
      if (ctx.freePlan) return [];
      const { token } = ctx;
      const { lang, client, itemId, limit, startAfter } = args;
      const { uid, idToken } = await authenticate(token);
      return await getTaskVersions({
        auth: { uid, token: idToken },
        lang,
        client,
        itemId,
        limit,
        startAfter,
      });
    },
    tasks: async (_, args, ctx) => {
      if (ctx.freePlan) return [];
      const { token } = ctx;
      const { lang, mark } = args;
      const { uid, idToken } = await authenticate(token);
      return await getTasks({ auth: { uid, token: idToken }, lang, mark });
    },
    task: async (_, args, ctx) => {
      const { id } = args;
      const auth = await resolveAuth(ctx);
      return await getTask({ auth, id });
    },
    items: async (_, args, ctx) => {
      const { lang, mark, client } = args;
      const auth = await resolveAuth(ctx);
      const items = await getItems({ auth, lang, mark, client });
      // A legacy client's green list also holds unmarked items, as green and unviewed.
      if (isLegacyMarks(ctx) && Number(mark) === GREEN_MARK) {
        noteLegacy(ctx, "items");
        const unmarked = await getItems({ auth, lang, mark: UNMARKED_MARK, client });
        return [...(unmarked ?? []), ...(items ?? [])];
      }
      return items;
    },
    itemCounts: async (_, args, ctx) => {
      const auth = await resolveAuth(ctx);
      return await countItems({ auth, langs: args.langs });
    },
    unmarkedLangs: async (_, _args, ctx) => {
      const auth = await resolveAuth(ctx);
      return await getUnmarkedLangs({ auth });
    },
    unviewedLangs: async (_, _args, ctx) => {
      noteLegacy(ctx, "unviewedLangs");
      const auth = await resolveAuth(ctx);
      return await getUnmarkedLangs({ auth, legacy: true });
    },
    itemNames: async (_, args, ctx) => {
      const auth = await resolveAuth(ctx);
      return await getItemNames({ auth, lang: args.lang, mark: args.mark ?? null });
    },
    item: async (_, args, ctx) => {
      const { id } = args;
      const auth = await resolveAuth(ctx);
      return await getItem({ auth, id });
    },
    spec: async (_, args, ctx) => {
      const { id } = args;
      const auth = await resolveAuth(ctx);
      return await getSpec({ auth, id });
    },
    itemClientTags: async (_, args, ctx) => {
      const { lang } = args;
      const auth = await resolveAuth(ctx);
      return await getItemClientTags({ auth, lang });
    },
    languages: async (_, args) => {
      const { search, domain } = args;
      // Internal dialects never belong in the CATALOG, which is what an agent routes
      // against: L0010 plans compositions and L0013 makes thumbnails, and neither is
      // a content-authoring target. They were reachable here because listLanguages()
      // filters `hidden` and `Deprecated` but not `internal` — invisible while no
      // search matched their text, and `keywords` made matches more likely ("mind map"
      // reached L0010, whose hint says it "maps a request to a language sequence").
      //
      // Filtered at this boundary rather than inside listLanguages() because the
      // router also uses that function to LOOK UP a language by id, internal ones
      // included; removing them there would quietly degrade those lookups. The
      // router already excludes internal from its own candidate list.
      const languages = await listLanguages({ search, domain });
      return languages.filter((l) => !l.internal);
    },
    language: async (_, args) => {
      const { id } = args;
      return await getLanguageInfo(id);
    },
    itemData: async (_, args, ctx) => {
      const { id } = args;
      const auth = await resolveAuth(ctx);
      const item = await getItem({ auth, id });
      if (!item || !item.taskId) {
        throw new NotFoundError("Item not found or has no associated task");
      }
      const data = await getData({ authToken: auth.token, id: item.taskId });
      return JSON.stringify(data);
    },
    softwareFrame: async (_, { itemId, frameId }, ctx) => {
      const auth = await resolveAuth(ctx);
      const f = await softwareFrame(auth, itemId, frameId);
      return { ...f, data: f.data === null ? null : JSON.stringify(f.data) };
    },
    softwareFrames: async (_, { itemId }, ctx) => {
      const auth = await resolveAuth(ctx);
      return (await softwareFrames(auth, itemId)).map(frameRecordOut);
    },
    softwareAcceptance: async (_, { itemId }, ctx) => {
      const auth = await resolveAuth(ctx);
      return softwareAcceptance(auth, itemId);
    },
  },
  Mutation: {
    acknowledgeFrame: async (_, args, ctx) => {
      const auth = await resolveAuth(ctx);
      return acknowledgeFrame(auth, { ...args, pins: parseJsonArg(args.pins, "pins") });
    },
    setSoftwareFrame: async (_, { itemId, frameId, settings }, ctx) => {
      const auth = await resolveAuth(ctx);
      return frameRecordOut(await setSoftwareFrame(auth, itemId, frameId, parseJsonArg(settings, "settings")));
    },
    generateCode: async (_, args, ctx) => {
      const auth = await resolveAuth(ctx);
      const { prompt, language, options, currentSrc, currentData, currentDataOrigin, conversationSummary, itemId } = args;
      // What `currentSrc` compiled to, as the client already had it (a JSON
      // string — the schema has no JSON scalar, and every other data-shaped
      // field here travels the same way). CONTEXT ONLY: some dialects keep
      // values outside the program, so the source alone cannot answer an edit
      // about them. Unparseable means no context, never a failed generation —
      // it decorates the prompt, so it must not be able to break it.
      let parsedCurrentData: unknown = null;
      if (typeof currentData === "string" && currentData.length > 0) {
        try {
          parsedCurrentData = JSON.parse(currentData);
        } catch {
          parsedCurrentData = null;
        }
      }
      try {
        // A respondent-bound item's session (respondent-session.ts); refused, as the
        // generator reports a failure, with nothing posted.
        let respondentSession: string | null;
        try {
          respondentSession = await respondentSessionForRequest({ auth, itemId, lang: language });
        } catch (err) {
          if (!(err instanceof RespondentSessionRefused)) throw err;
          return { src: null, taskId: null, language, errors: [{ message: err.message, code: err.reason, from: -1, to: -1 }], upstreamLangs: [] };
        }
        const origin = parsedCurrentData == null ? undefined : currentDataOriginOf(currentDataOrigin);
        return await generateCodeForRequest({ auth, prompt, language, options, currentSrc, currentData: parsedCurrentData, currentDataOrigin: origin, conversationSummary, itemId, respondentSession: respondentSession ?? undefined });
      } catch (error) {
        if (error instanceof FreePlanError) throw error;
        console.error("Error in generateCode mutation:", error);
        throw error;
      }
    },

    // Async generation: mark the item "generating" and enqueue a Cloud Task that
    // runs the (60-110s) generation in /api/generate-job, then return immediately.
    // Lets MCP clients with short tool-call timeouts poll get_item for completion
    // instead of holding one long call. See src/lib/generation-queue.ts.
    startCodeGeneration: (_, args, ctx) => startGeneration(ctx, args),

    postTask: async (_, args, ctx) => {
      const { lang, code: codeStr, ephemeral, item } = args;
      const auth = await resolveAuth(ctx);
      // The console posts a task for a hand edit of an item's code (and for a
      // thumbnail): authoring, which a Free account can't do.
      await assertCanAuthor(auth, "post_task");
      const code = JSON.parse(codeStr);
      const task: Record<string, unknown> = { lang, code };
      if (item) {
        task.item = item;
      }
      // A task backing a public item must itself be public, else anonymous
      // viewers can't load edits. Visibility follows the item; free-plan items
      // are never public. (isPublic posts anonymously, so the task is created
      // public — no owner uid needed: public reads bypass the acl uid check.)
      let isPublic = false;
      if (item && !auth.freePlan) {
        const existing = await getItem({ auth, id: item });
        isPublic = !!existing?.isPublic;
      }
      const { id } = await postTask({ auth, task, ephemeral: ephemeral || auth.freePlan, isPublic });
      return id;
    },
    logCompile: async (_, args, ctx) => {
      const { units, id, timestamp, status, data } = args;
      console.log(
        "logCompile()",
        "units=" + units,
      );
      if (ctx.freePlan) {
        return JSON.stringify({ success: true });
      }
      const { token } = ctx;
      const { uid, idToken } = await authenticate(token);
      const resp = await logCompile({ auth: { uid, token: idToken }, units, id, timestamp, status, data });
      return resp;
    },
    createItem: async (_, args, ctx) => {
      const { lang, name, taskId, mark, help, isPublic, client, upstreamLangs, source, label, sourceItemId } = args;
      const auth = await resolveAuth(ctx);
      return await createItem({ auth, lang, name, taskId, mark, help, isPublic, client, upstreamLangs, source, label, sourceItemId, origin: parseWriteOrigin(args.origin) });
    },
    updateItem: async (_, args, ctx) => {
      const { id, name, taskId, mark, help, isPublic, client, upstreamLangs, source, label, clientSaveId, baseRevision, clearUnviewedThrough } = args;
      if (typeof clearUnviewedThrough === "number") noteLegacy(ctx, "clearUnviewedThrough");
      const auth = await resolveAuth(ctx);
      return await updateItem({
        auth, id, name, taskId, mark, help, isPublic, client, upstreamLangs, source, label,
        origin: parseWriteOrigin(args.origin),
        clientSaveId: clientSaveId ?? undefined,
        baseRevision: baseRevision ?? undefined,
      });
    },
    markItemViewed: async (_, args, ctx) => {
      const auth = await resolveAuth(ctx);
      return await markItemViewed({ auth, id: args.id, revision: args.revision, unmarkSeq: args.unmarkSeq });
    },
    acknowledgeItemViewed: async (_, args, ctx) => {
      noteLegacy(ctx, "acknowledgeItemViewed");
      const auth = await resolveAuth(ctx);
      return await acknowledgeItemViewed({ auth, id: args.id, revision: args.revision });
    },
    setCurrentConnection: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      return await viaPolicy("write", () => setCurrentConnection({ auth, lang: args.lang, connectionId: args.connectionId ?? null }));
    },
    retryItemWrite: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      return await viaPolicy("write", () => retryItemWrite({ auth, id: args.id }));
    },
    reconcileItemWrite: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      try {
        return await reconcileItemWrite({ auth, id: args.id });
      } catch (err) {
        // A refusal says why in plain language, not as a reason code.
        if (err instanceof PolicyError) throw new ConnectionRefusedError(describeReconcileRefusal(err.reason), err, "read");
        throw err;
      }
    },
    recompileItem: async (_, args, ctx) => {
      const auth = await resolveAuth(ctx);
      return await viaPolicy("write", () => recompileItem({ auth, id: args.id }));
    },
    republishItem: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      return await viaPolicy("write", () => republishItem({ auth, id: args.id }));
    },
    shareItem: async (_, args, ctx) => {
      requireFullAccount(ctx, "sharing");
      const { token } = ctx;
      const { itemId } = args;
      // An exact account ID: there is no account search (AT-02).
      if (!isAccountId(args.targetUserId)) throw new InvalidInputError("An account ID is 40 hexadecimal characters, with or without 0x.");
      const targetUserId = normalizeAccountId(args.targetUserId);
      if (isSystemAccount(targetUserId)) return { success: false, message: "Target user not found", newItemId: null };
      const { uid, idToken } = await authenticate(token);
      return await shareItem({ auth: { uid, token: idToken }, itemId, targetUserId });
    },
    claimFreePlanSession: async (_, args, ctx) => {
      // Instrument failures that happen BEFORE the transfer runs (auth, token
      // verification, credentials) — claimFreePlanSession logs its own ok/error,
      // so `enteredInner` prevents double-logging transfer-phase failures.
      let sessionNamespace: string | undefined;
      let enteredInner = false;
      try {
        if (ctx.freePlan) {
          throw new ForbiddenError("Claim requires a real account, not a free-plan session.");
        }
        const { token } = ctx;
        if (!token) {
          throw new AuthenticationError("Authentication required.");
        }
        const { uid, idToken } = await authenticate(token);

        let payload;
        try {
          payload = await verifyClaimToken(args.token);
        } catch (err: any) {
          throw new ForbiddenError(`Invalid or expired claim link: ${err?.message || "verification failed"}`);
        }
        sessionNamespace = payload.sessionNamespace;

        const { uid: trialUid, idToken: trialIdToken } = await getFreePlanCredentials();
        enteredInner = true;
        return await claimFreePlanSession({
          auth: { uid, token: idToken },
          trialAuth: { uid: trialUid, token: trialIdToken },
          sessionNamespace: payload.sessionNamespace,
          sessionUuid: payload.sessionUuid,
        });
      } catch (err: any) {
        if (!enteredInner) {
          logClaimEvent({
            outcome: "error",
            session: sessionNamespace ?? "unverified",
            err: String(err?.message ?? err),
          });
        }
        throw err;
      }
    },
    createConnection: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      return await viaPolicy("write", () => createConnection(auth.token, {
        backend: args.backend, label: args.label, key: args.key, secret: args.secret,
      }));
    },
    rotateConnection: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      await viaPolicy("write", () => rotateConnection(auth.token, args.connectionId, { key: args.key, secret: args.secret }));
      return true;
    },
    disableConnection: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      await viaPolicy("write", () => disableConnection(auth.token, args.connectionId));
      return true;
    },
    shareConnection: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const byEmail = typeof args.email === "string" && args.email.trim() !== "";
      const byAccount = typeof args.accountId === "string" && args.accountId.trim() !== "";
      if (byEmail === byAccount) throw new InvalidInputError("Enter an email address or an account ID.");
      if (byEmail && !isEmail(args.email)) throw new InvalidInputError("Enter a valid email address.");
      if (byAccount && !isAccountId(args.accountId)) throw new InvalidInputError("An account ID is 40 hexadecimal characters, with or without 0x.");
      const access = grantAccess(args);
      const auth = await resolveAuth(ctx);
      if (byAccount) {
        const recipientUid = normalizeAccountId(args.accountId);
        if (recipientUid === auth.uid) throw new InvalidInputError("You already own this connection.");
        if (isSystemAccount(recipientUid) || !(await accountExists(recipientUid))) throw new NotFoundError("No account has that ID.");
        const recipientLabel = (await profileName(recipientUid)) || accountLabel(recipientUid);
        await viaPolicy("write", () => shareConnection(auth.token, args.connectionId, {
          recipientUid,
          recipientLabel,
          ...access,
        }));
        return true;
      }
      // Always pending, whether or not an account has this email (AT-02).
      const pending = emailShare(args.email, await verifiedEmailHashes(auth.token));
      await viaPolicy("write", () => shareConnection(auth.token, args.connectionId, { ...pending, ...access }));
      return true;
    },
    updateConnectionGrant: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const access = grantAccess(args);
      const auth = await resolveAuth(ctx);
      await viaPolicy("write", () => updateConnectionGrant(auth.token, args.connectionId, args.grantId, access));
      return true;
    },
    revokeConnectionGrant: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      await viaPolicy("write", () => revokeConnectionGrant(auth.token, args.connectionId, args.grantId));
      return true;
    },
    setOwnerPermissions: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      const permissions = Array.isArray(args.permissions) ? args.permissions.map(({ lang, fn }) => ({ lang, fn })) : null;
      await viaPolicy("write", () => setOwnerPermissions(auth.token, args.connectionId, permissions));
      return true;
    },
    leaveSharedConnection: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      await viaPolicy("write", () => leaveSharedConnection(auth.token, args.connectionId));
      return true;
    },
    deleteConnection: async (_, args, ctx) => {
      requireFullAccount(ctx, "connections");
      const auth = await resolveAuth(ctx);
      await viaPolicy("write", () => deleteConnection(auth.token, args.connectionId));
      return true;
    },
  },
  ItemWrite: {
    checkable: write => Boolean(reconcileTarget(write)),
  },
  // A diagnostic's fields pass through only as strings: one a language sends
  // in another type reads as null rather than failing the query.
  CodeError: {
    code: e => (typeof e?.code === "string" ? e.code : null),
    reason: e => (typeof e?.reason === "string" ? e.reason : null),
    category: e => (typeof e?.category === "string" ? e.category : null),
    severity: e => (typeof e?.severity === "string" ? e.severity : null),
  },
  Item: {
    // Legacy clients (no X-GC-Marks: 1) don't know mark 6: it reads as green, unviewed.
    mark: (parent, _, ctx) => (isLegacyMarks(ctx) ? legacyMark(parent) : parent?.mark),
    unviewed: (parent, _, ctx) => (isLegacyMarks(ctx) ? legacyUnviewed(parent) : isUnmarkedItem(parent)),
    task: async (parent, _, ctx) => {
      if (!parent?.taskId) return null;
      const auth = await resolveAuth(ctx);
      return await getTask({ auth, id: parent.taskId });
    },
  },
};

const schema = makeExecutableSchema({ typeDefs, resolvers });

/** Telemetry-only connection hints. Absent is always fine — see contextFactory. */
function readClientHints(req): {
  clientKind?: string;
  geoCountry?: string;
  internalHeader?: string;
  marksProtocol?: string;
} {
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  return {
    clientKind: one(req.headers["x-client-kind"]),
    geoCountry: one(req.headers["x-client-geo"]),
    internalHeader: one(req.headers["x-gc-internal"]),
    marksProtocol: one(req.headers["x-gc-marks"]),
  };
}

async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Free-Plan-Session, X-Client-Kind, X-Client-Geo, X-GC-Internal, X-GC-Marks",
  );

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const request = {
    method: req.method,
    headers: req.headers,
    query: req.query,
    body: req.body,
  };
  if (shouldRenderGraphiQL(request)) {
    const { auth_token } = req.query;
    const html = renderGraphiQL({
      endpoint: "/api",
      headers: `{ "authorization": "${auth_token}" }`,
    });
    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } else {
    let freePlan: Awaited<ReturnType<typeof admitRequest>>;
    try {
      freePlan = await admitRequest(req);
    } catch (err) {
      // A rejected free-plan session (bad signature, expired, or raw uuid once
      // signed sessions are required) is an auth failure, not a GraphQL error.
      // Rate-limit rejections land here too and carry their own 429 + payload.
      const status = (err as any)?.status || 401;
      const payload = (err as any)?.payload || { error: "free_plan_session_invalid" };
      res.status(status).json(payload);
      return;
    }
    const { operationName, query, variables } = getGraphQLParameters(request);
    const result = await processRequest({
      operationName,
      query,
      variables,
      request,
      schema,
      contextFactory: () => ({
        token: req.headers.authorization,
        freePlan: freePlan.freePlan,
        sessionUuid: freePlan.freePlan ? freePlan.sessionUuid : undefined,
        sessionNamespace: freePlan.freePlan ? freePlan.sessionNamespace : undefined,
        // Caller-asserted telemetry hints, headers rather than GraphQL args
        // because they describe the connection, not the mutation — same
        // convention as X-Free-Plan-Session. Sanitized where they are stored
        // (workspace-registry). NEVER used for authorization or quota.
        ...readClientHints(req),
      }),
    });
    sendResult(result, res);
  }
}

export default withInstallation(handler);
