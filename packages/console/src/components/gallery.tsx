import { Fragment, useCallback, useMemo, useState, useEffect, useRef } from 'react'
import { ITEM_RUN_EVENT } from './ItemConnection';
import { viewConnectionId } from '@graffiticode-app/core/lib/connectable';
import { canRetryWrite, describeWriteProblem } from '@graffiticode-app/core/lib/write-errors';
import Link from 'next/link';
import useSWR, { mutate as mutateKey } from "swr";
import { useRouter } from 'next/router';
import { Dialog, Transition, Menu } from '@headlessui/react'
import {
  XMarkIcon,
  ChevronDoubleLeftIcon,
} from '@heroicons/react/24/outline'
import Editor from './editor';
import { ImageGallery } from './ImageGallery';
import SignIn from "./SignIn";
import { getAccessToken, loadItems, loadItemClientTags, createItem, updateItem, getData, getItem, getTask, compile, loadTaskVersions, retryItemWrite, markItemViewed } from '../utils/swr/fetchers';
import { readItemsCache, writeItemsCache } from '../utils/items-cache';
import useGraffiticodeAuth from "@graffiticode/auth-react";
import FormView from "./FormView";
import { PreviewTabBar, PreviewTabPanes, normalizePreviewTab, PREVIEW_TAB_STORAGE_KEY } from "./PreviewTabs";
import { StatePanel } from "./StatePanel";
import { usePreviewSnapshot } from "../hooks/use-preview-snapshot";
import useLocalStorage from "../hooks/use-local-storage";
import { previewContextKey } from "../lib/preview-snapshot";
import { useFormForwarding, usePreviewInstance, type FormEntry } from "../hooks/use-form-forwarding";
import { Disclosure } from '@headlessui/react'
import { ChevronRightIcon } from '@heroicons/react/20/solid'
import ItemsNav from "./ItemsNav";
import { PlusIcon } from '@heroicons/react/20/solid';
import ItemsHeaderMenu, { DEFAULT_SORT, DEFAULT_DATE_FILTER, Sort, DateFilter } from "./items-header-menu";
import { ClientOption, ALL_CLIENT, clientOptionForId } from "./client-selector";
import { useCatalog } from "../lib/catalog";
import { usePublicConfig } from "../lib/public-config";
// Newest N versions of the open item. Defined next to the merge that reads it,
// which needs to know when a history came back truncated.
import { ITEM_VERSIONS_LIMIT } from "../utils/itemVersions";
import { SaveQueue, classifySaveError, draftPayload, retryDelayMs, type SaveQueueEvent } from "../lib/save-queue";
import { MarkOnView } from "../lib/mark-on-view";
import { UNMARKED_MARK, isUnmarked, rowSquare } from "../lib/marks";
import { appliedOf, isNewerThanApplied, parseHelp, revisionOf, unmarkSeqOf, type AppliedItem, type DeferredLoad, type PendingLoad } from "../lib/open-item";
import { unmarkedLangsKey } from "../hooks/use-unmarked-langs";

const normalizeLangId = (raw: any): string | null => {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/^L/i, '').trim();
  if (!s) return null;
  return s.padStart(4, '0');
};

// Broadcasts a selection change so the top nav can rebuild its hrefs (e.g.
// /tasks → /tasks/<currentTaskId>) without polling localStorage. The lang
// lets the nav gate the detail URL: if the user later switches languages on
// another page, a stale item from a different language shouldn't hijack the
// Items/Tasks links.
const broadcastSelection = (kind: 'itemId' | 'taskId', id: string | null, lang: string | null) => {
  if (typeof window === 'undefined') return;
  if (id) {
    localStorage.setItem(`graffiticode:selected:${kind}`, id);
    if (lang) localStorage.setItem(`graffiticode:selected:${kind}:lang`, lang);
  }
  window.dispatchEvent(new CustomEvent(`gc:selected-${kind}`, { detail: { id: id || null, lang: lang || null } }));
};

const parseId = id => {
  if (!id) {
    return {taskId: ""};
  }
  const parts = id.split("+");
  return {
    taskId: parts[0],
    dataId: parts.length > 1 && parts.slice(1).join("+"),
  };
};

function classNames(...classes) {
  return classes.filter(Boolean).join(' ')
}

function getId({ taskId, dataId }) {
  return taskId + (dataId && `+${dataId}` || "");
}

export default function Gallery({ lang, mark, setMark, hideItemsNav = false, itemId: initialItemId = null, client, setClient, sort = DEFAULT_SORT, setSort, dateFilter = DEFAULT_DATE_FILTER, setDateFilter, setLanguage }: { lang: any; mark: any; setMark?: (m: any) => void; hideItemsNav?: boolean; itemId?: string | null; client?: ClientOption; setClient?: (c: ClientOption) => void; sort?: Sort; setSort?: (s: Sort) => void; dateFilter?: DateFilter; setDateFilter?: (d: DateFilter) => void; setLanguage?: (lang: any) => void }) {
  const { findLanguageByNumber } = useCatalog();
  const brandName = usePublicConfig().brand.name;
  const router = useRouter();
  const isItemDetailRoute = router.pathname === '/items/[id]';
  const clientOption: ClientOption = client || ALL_CLIENT;
  const clientId = clientOption.id;
  const [ hideEditor, setHideEditor ] = useState(false);
  const [ formHeight, setFormHeight ] = useState(350);
  const [ taskId, setTaskId ] = useState("");
  // Bumped when the selected item is run through its connection, so the
  // preview remounts and loads the new stored result.
  const [ previewRun, setPreviewRun ] = useState(0);
  // How the pending taskId change came about, and a short description of it, for
  // the version record written server-side. Set by whoever advances the taskId;
  // read at save time, then cleared so a later metadata-only save (a rename, a
  // mark change) doesn't inherit stale provenance.
  const versionSourceRef = useRef<string | undefined>(undefined);
  const versionLabelRef = useRef<string | undefined>(undefined);
  const setTaskIdWithSource = useCallback((newTaskId: string, source?: string, label?: string) => {
    versionSourceRef.current = source;
    versionLabelRef.current = label;
    setTaskId(newTaskId);
  }, []);
  const [ isCreatingItem, setIsCreatingItem ] = useState(false);
  const [ systemAlert, setSystemAlert ] = useState<string | null>(null);
  const dismissedAlertRef = useRef<string | null>(null);
  // The save whose item-bank write failed or was skipped (lastWrite), shown as
  // a banner over the preview until a later write succeeds, the user dismisses
  // it, or another item is opened. What it says is read live from the item, so
  // a successful retry (here or in the item's Connection panel) clears it.
  const [ writeBanner, setWriteBanner ] = useState<{ itemId: string; taskId: string } | null>(null);
  const [ retryingWrite, setRetryingWrite ] = useState(false);
  const [ retryWriteError, setRetryWriteError ] = useState<string | null>(null);
  const itemsNavRef = useRef<any>(null);

  // Save the current taskId to localStorage when it changes so it can be used in Tasks view
  useEffect(() => {
    if (taskId) broadcastSelection('taskId', taskId, normalizeLangId(lang));
  }, [taskId, lang]);
  const [ isItemsPanelCollapsed, setIsItemsPanelCollapsed ] = useState(
    typeof window !== 'undefined' && localStorage.getItem('graffiticode:itemsPanelCollapsed') === 'true'
  );
  const [ isEditorPanelCollapsed, setIsEditorPanelCollapsed ] = useState(
    typeof window !== 'undefined' && localStorage.getItem('graffiticode:editorPanelCollapsed') === 'true'
  );
  const [ isFormPanelCollapsed, setIsFormPanelCollapsed ] = useState(
    typeof window !== 'undefined' && localStorage.getItem('graffiticode:formPanelCollapsed') === 'true'
  );
  const [ isAssetsPanelCollapsed, setIsAssetsPanelCollapsed ] = useState(
    typeof window !== 'undefined' && localStorage.getItem('graffiticode:assetsPanelCollapsed') === 'true'
  );
  const [ assetsPanelWidth, setAssetsPanelWidth ] = useState(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem('graffiticode:assetsPanelWidth') : null;
    return saved ? parseInt(saved) : 210;
  });
  const [ itemsPanelWidth, setItemsPanelWidth ] = useState(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem('graffiticode:itemsPanelWidth') : null;
    return saved ? parseInt(saved) : 210;
  });
  const [ items, setItems ] = useState([]);
  const [ selectedItemId, setSelectedItemId ] = useState("");
  const [ editorCode, setEditorCode ] = useState("");
  const [ editorHelp, setEditorHelp ] = useState([]);
  // The form's latest edit, with the preview instance it came from.
  const [ formEntry, setFormEntry ] = useState<FormEntry | null>(null);
  // Build-time state-layer languages (planner-composed upstreams) for the
  // currently selected item. Length == number of '+' segments after the head.
  const [ upstreamLangs, setUpstreamLangs ] = useState<string[]>([]);
  // Live-sync: true while the open editor holds unsaved local edits. Gates the
  // write-back effect so a poll/adopt never pushes stale local state back, and
  // distinguishes a local edit from a remote one.
  const editorDirtyRef = useRef(false);
  // What the editor actually shows (lib/open-item.ts): written only when a load's
  // source has been applied, or when our own confirmed save is the content shown.
  // Live sync compares the server against it, so a load that failed or was
  // cancelled leaves the item newer than what is applied, and is retried.
  const appliedRef = useRef<AppliedItem | null>(null);
  const [ appliedItemId, setAppliedItemId ] = useState<string | null>(null);
  // The load in flight. A token makes every older load (and its result) void:
  // a newer load, a local edit, clearing the selection, an account change.
  const loadTokenRef = useRef(0);
  const pendingLoadRef = useRef<PendingLoad | null>(null);
  // A load that finished while a save of the same item was still pending; it is
  // reconciled when that item's save queue drains.
  const deferredLoadRef = useRef<DeferredLoad | null>(null);
  // Bumped whenever the pane's content changes identity. Editor callbacks are
  // bound to it, so async work started for earlier content (a parse, a task post,
  // a help-history fetch) can't write into what is shown now.
  const editorEpochRef = useRef(0);
  const [ editorEpoch, setEditorEpoch ] = useState(0);
  // Counts local edits; a save's response moves the applied state only if no
  // edit came after it.
  const editSeqRef = useRef(0);
  // Re-runs live sync when nothing it depends on changed (a retry after a failed
  // load, a cancelled load, a drained save queue).
  const [ syncTick, setSyncTick ] = useState(0);
  const loadRetryRef = useRef<{ failures: number; timer: ReturnType<typeof setTimeout> | null }>({ failures: 0, timer: null });
  const [ remoteUpdateAvailable, setRemoteUpdateAvailable ] = useState(false);
  // A save refused because the item moved on (or found it moved on): the local
  // draft is kept until the user loads the remote content or keeps theirs.
  const [ saveConflict, setSaveConflict ] = useState<{ itemId: string; currentRevision: number | null } | null>(null);
  const [ saveError, setSaveError ] = useState<{ itemId: string; stopped: boolean } | null>(null);
  // Re-renders the rows' dots when an acknowledgement starts or settles.
  const [ , setAckVersion ] = useState(0);
  // The deep link's first resolution: the direct-item fallback applies only to it.
  const routeResolvedRef = useRef<string | null>(null);
  const [ editorPanelWidth, setEditorPanelWidth ] = useState(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem('graffiticode:editorPanelWidth') : null;
    return saved ? parseFloat(saved) : 50;
  }); // Percentage width for desktop
  const [ previewPanelHeight, setPreviewPanelHeight ] = useState(() => {
    const saved = typeof window !== 'undefined' ? localStorage.getItem('graffiticode:previewPanelHeight') : null;
    return saved ? parseFloat(saved) : 50;
  }); // Percentage height for mobile
  const { user } = useGraffiticodeAuth();
  const { data: accessToken } = useSWR(
    user && { user } || null,
    getAccessToken,
  );
  const editorRef = useRef<any>(null);
  const editorPanelRef = useRef<HTMLDivElement>(null);
  const previewPanelRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Detect if we're in editor mode
  const isEditorMode = useRef(false);
  const editorOrigin = useRef(null);
  const openerWindowRef = useRef(null);

  // Track current viewport type to detect changes
  const [ currentViewport, setCurrentViewport ] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth >= 1024 ? 'desktop' : 'mobile'
  );

  // Handle viewport changes
  useEffect(() => {
    const handleViewportChange = () => {
      const newViewport = window.innerWidth >= 1024 ? 'desktop' : 'mobile';
      if (newViewport !== currentViewport) {
        setCurrentViewport(newViewport);
        // Only restore saved sizes for the new viewport if panels are at default sizes
        // This prevents resizing when taskId changes or other state updates occur
        if (newViewport === 'desktop') {
          // Only restore if editor panel is at default 50% width
          if (editorPanelWidth === 50) {
            const saved = localStorage.getItem('graffiticode:editorPanelWidth');
            if (saved) setEditorPanelWidth(parseFloat(saved));
          }
        } else {
          // Only restore if preview panel is at default 50% height
          if (previewPanelHeight === 50) {
            const saved = localStorage.getItem('graffiticode:previewPanelHeight');
            if (saved) setPreviewPanelHeight(parseFloat(saved));
          }
        }
      }
    };

    window.addEventListener('resize', handleViewportChange);
    return () => window.removeEventListener('resize', handleViewportChange);
  }, [currentViewport, editorPanelWidth, previewPanelHeight]);

  useEffect(() => {
    // Check if we were opened from editor (has opener and sessionStorage flag)
    if (typeof window !== 'undefined' && window.opener) {
      const editorData = sessionStorage.getItem('graffiticode:editor');
      if (editorData) {
        try {
          const data = JSON.parse(editorData);
          isEditorMode.current = true;
          editorOrigin.current = data.origin;
        } catch (e) {
          console.error('Failed to parse editor data:', e);
        }
      }

      // Also check URL parameters for editor mode
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.get('editorMode') === 'true' && urlParams.get('editorOrigin')) {
        isEditorMode.current = true;
        editorOrigin.current = urlParams.get('editorOrigin');
      }
    }
  }, []);

  // Listen for establish-communication from the opener window (e.g. Learnosity custom layout)
  useEffect(() => {
    const handleMessage = (event) => {
      if (event.data?.type === 'establish-communication' && event.source) {
        openerWindowRef.current = event.source;
        editorOrigin.current = event.origin;
        isEditorMode.current = true;
        // Send acknowledgment
        try {
          (event.source as Window).postMessage({ type: 'graffiticode-ready' }, event.origin);
        } catch (e) {
          console.warn('[Gallery] Failed to send graffiticode-ready:', e);
        }
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  // Latest values for the async paths below, which outlive the render that started them.
  const userRef = useRef(user);
  userRef.current = user;
  const selectedItemIdRef = useRef<string | null>(null);

  // Content saves (lib/save-queue.ts) and acknowledgements (lib/view-ack.ts). Their
  // events are handled further down, once the list's state exists.
  const saveEventRef = useRef<(e: SaveQueueEvent) => void>(() => {});
  const ackSettledRef = useRef<(id: string) => void>(() => {});
  const saveQueueRef = useRef<SaveQueue | null>(null);
  if (!saveQueueRef.current) {
    saveQueueRef.current = new SaveQueue({
      send: async (itemId, draft) => {
        // Content only (draftPayload): an autosave never carries name, mark or visibility.
        const r = await updateItem({ user: userRef.current, id: itemId, ...draftPayload(draft) });
        return {
          savedRevision: Number(r?.savedRevision ?? 0), savedTaskId: r?.savedTaskId ?? null, savedUpdated: r?.savedUpdated ?? null,
          headRevision: Number(r?.headRevision ?? r?.savedRevision ?? 0), headTaskId: r?.headTaskId ?? null, item: r,
        };
      },
      classify: classifySaveError,
      onEvent: (e) => saveEventRef.current(e),
      hasLocalDraft: (itemId) => selectedItemIdRef.current === itemId && editorDirtyRef.current,
    });
  }
  const saveQueue = saveQueueRef.current;
  const markOnViewRef = useRef<MarkOnView | null>(null);
  if (!markOnViewRef.current) {
    markOnViewRef.current = new MarkOnView({
      send: (id, revision, unmarkSeq) => markItemViewed({ user: userRef.current, id, revision, unmarkSeq }),
      stillDisplayed: (id, revision, unmarkSeq) => {
        const a = appliedRef.current;
        return Boolean(a && a.id === id && a.revision === revision && a.markableSeq === unmarkSeq);
      },
      onSettled: (id) => ackSettledRef.current(id),
      onChange: () => setAckVersion(v => v + 1),
    });
  }
  const markOnView = markOnViewRef.current;
  useEffect(() => () => { markOnView.reset(); saveQueue.reset(); }, [markOnView, saveQueue]);

  // The selected item, once marked on view under the unmarked filter: the list's next
  // revalidation no longer holds it (it is green now), and it stays in place, shown
  // green, until the selection or the filter changes.
  const stickyRowRef = useRef<{ id: string; item: any } | null>(null);
  const markFilterRef = useRef<number | null>(null);
  markFilterRef.current = mark?.id ?? null;
  // Mark the shown item green (lib/mark-on-view.ts), keeping its row in place.
  const markShown = useCallback((item: any, revision: number, unmarkSeq: number, opts: { explicit?: boolean } = {}) => {
    if (markFilterRef.current === UNMARKED_MARK && selectedItemIdRef.current === item.id) {
      stickyRowRef.current = { id: item.id, item };
    }
    markOnView.mark(item.id, revision, unmarkSeq, opts);
  }, [markOnView]);

  // Every older load, and its result, is void from here.
  const invalidateLoad = useCallback(() => {
    loadTokenRef.current += 1;
    if (pendingLoadRef.current) {
      pendingLoadRef.current = null;
      // A cancelled refresh: live sync looks again (and, with the editor now
      // dirty, offers the reload prompt).
      setSyncTick(t => t + 1);
    }
  }, []);

  const bumpEpoch = useCallback(() => {
    editorEpochRef.current += 1;
    setEditorEpoch(editorEpochRef.current);
  }, []);

  // Show `item` with its source: the only place the applied state advances from a load.
  const applyLoaded = useCallback((item: any, src: string) => {
    pendingLoadRef.current = null;
    const r = loadRetryRef.current;
    r.failures = 0;
    if (r.timer) { clearTimeout(r.timer); r.timer = null; }
    const applied = appliedOf(item);
    appliedRef.current = applied;
    setAppliedItemId(applied.id);
    bumpEpoch();
    editorDirtyRef.current = false;
    setRemoteUpdateAvailable(false);
    setSaveConflict(prev => (prev && prev.itemId === applied.id ? null : prev));
    versionSourceRef.current = undefined;
    versionLabelRef.current = undefined;
    setTaskId(item.taskId ?? "");
    setEditorCode(src);
    setEditorHelp(parseHelp(item.help));
    setUpstreamLangs(Array.isArray(item.upstreamLangs) ? item.upstreamLangs : []);
    saveQueue.rebase(applied.id, applied.revision);
    // New content on screen: an unmarked item is marked green.
    if (isUnmarked(item)) markShown(item, applied.revision, applied.markableSeq);
  }, [bumpEpoch, saveQueue, markShown]);

  // A finished load: applied only if nothing superseded it, the same account and
  // item are still current, no save of the item is pending, and it is still newer
  // than what is shown.
  const settleLoad = useCallback((load: PendingLoad, src: string | null) => {
    if (loadTokenRef.current !== load.token) return;
    if (userRef.current?.uid !== load.uid || selectedItemIdRef.current !== load.item.id) {
      pendingLoadRef.current = null;
      return;
    }
    if (src === null) {
      // Failed or empty: what is applied doesn't move, and a timer looks again.
      pendingLoadRef.current = null;
      const r = loadRetryRef.current;
      r.failures += 1;
      if (r.timer) clearTimeout(r.timer);
      r.timer = setTimeout(() => { r.timer = null; setSyncTick(t => t + 1); }, retryDelayMs(r.failures));
      return;
    }
    if (!saveQueue.isDrained(load.item.id)) {
      pendingLoadRef.current = null;
      const prev = deferredLoadRef.current;
      if (!prev || prev.item.id !== load.item.id || load.revision > prev.revision) {
        deferredLoadRef.current = { ...load, src, epoch: editorEpochRef.current };
      }
      return;
    }
    if (!load.force && !isNewerThanApplied(load.item, appliedRef.current)) {
      pendingLoadRef.current = null;
      return;
    }
    applyLoaded(load.item, src);
  }, [applyLoaded, saveQueue]);

  // Load `item`'s source and show it once it arrives (settleLoad).
  const startLoad = useCallback((item: any, { force = false }: { force?: boolean } = {}) => {
    const u = userRef.current;
    if (!u) return;
    loadTokenRef.current += 1;
    const load: PendingLoad = { token: loadTokenRef.current, uid: u.uid, item, revision: revisionOf(item), force };
    pendingLoadRef.current = load;
    if (!item.taskId) {
      // Nothing to fetch: an item with no task shows an empty, editable pane at once.
      settleLoad(load, "");
      return;
    }
    getTask({ user: u, id: item.taskId }).then(
      (task) => settleLoad(load, typeof task?.src === "string" ? task.src : null),
      (err) => {
        console.error("Failed to load item source:", err);
        settleLoad(load, null);
      },
    );
  }, [settleLoad]);

  // Show the server's `item`: if exactly that revision is already shown, a user's own
  // selection (`explicit`) marks it, under whatever unmark it carries now; else load it.
  const adoptItem = useCallback((item: any, { explicit = false }: { explicit?: boolean } = {}) => {
    const applied = appliedRef.current;
    if (applied && applied.id === item.id && applied.revision === revisionOf(item) && applied.taskId === (item.taskId ?? null)) {
      const seq = unmarkSeqOf(item);
      applied.observedSeq = Math.max(applied.observedSeq, seq);
      if (explicit) applied.markableSeq = seq;
      if (isUnmarked(item) && seq === applied.markableSeq) markShown(item, applied.revision, seq, { explicit });
      return;
    }
    startLoad(item);
  }, [startLoad, markShown]);

  // Make `item` the selection. The pane keeps showing what is applied, read-only,
  // until the item's own source arrives.
  const selectItem = useCallback((item: any, opts: { explicit?: boolean } = {}) => {
    if (selectedItemIdRef.current !== item.id) {
      invalidateLoad();
      deferredLoadRef.current = null;
      markOnView.cancelRetries(item.id);
      stickyRowRef.current = null;
      const r = loadRetryRef.current;
      if (r.timer) clearTimeout(r.timer);
      r.timer = null;
      r.failures = 0;
      selectedItemIdRef.current = item.id;
      setSelectedItemId(item.id);
      setRemoteUpdateAvailable(false);
    }
    adoptItem(item, opts);
  }, [adoptItem, invalidateLoad, markOnView]);

  // Nothing open.
  const clearSelection = useCallback(() => {
    invalidateLoad();
    deferredLoadRef.current = null;
    markOnView.cancelRetries(null);
    stickyRowRef.current = null;
    selectedItemIdRef.current = "";
    appliedRef.current = null;
    setAppliedItemId(null);
    bumpEpoch();
    setSelectedItemId("");
    setTaskId("");
    setEditorCode("");
    setEditorHelp([]);
    setUpstreamLangs([]);
    editorDirtyRef.current = false;
    setRemoteUpdateAvailable(false);
  }, [bumpEpoch, invalidateLoad, markOnView]);

  // A local edit: it voids any load in flight, so a late result can't overwrite it.
  const noteLocalEdit = useCallback(() => {
    editorDirtyRef.current = true;
    editSeqRef.current += 1;
    invalidateLoad();
  }, [invalidateLoad]);

  // Editor callbacks, bound to the content they were created for: a call from
  // async work begun for earlier content does nothing. The Editor is remounted
  // per epoch (its key), so its own state starts over with the content.
  const editorCallbacks = useMemo(() => {
    const epoch = editorEpoch;
    const current = () => epoch === editorEpochRef.current;
    return {
      setTaskId: (newTaskId: string, source?: string, label?: string) => {
        if (!current()) return;
        noteLocalEdit();
        setTaskIdWithSource(newTaskId, source, label);
      },
      onCodeChange: (code: string) => {
        if (!current()) return;
        noteLocalEdit();
        setEditorCode(code);
      },
      onHelpChange: (help: any) => {
        if (!current()) return;
        noteLocalEdit();
        setEditorHelp(help);
      },
      setUpstreamLangs: (next: any) => {
        if (!current()) return;
        noteLocalEdit();
        setUpstreamLangs(next);
      },
      // A prior task from the help panel becomes the item's current state.
      onLoadTaskFromHelp: async (taskIdToLoad: string) => {
        const u = userRef.current;
        if (!taskIdToLoad || !u || !current()) return;
        try {
          const taskData = await getTask({ user: u, id: taskIdToLoad });
          if (!taskData || !current()) return;
          noteLocalEdit();
          setTaskIdWithSource(taskIdToLoad, "editor");
          setEditorCode(taskData.src || "");
          // A compound chain carries its upstreams; without this the previous
          // item's upstreamLangs would be persisted and fed to the compiler.
          if (Array.isArray(taskData.langs)) setUpstreamLangs(taskData.langs.slice(1));
        } catch (error) {
          console.error('Failed to load task from help panel:', error);
        }
      },
    };
  }, [editorEpoch, noteLocalEdit, setTaskIdWithSource]);

  // Load items from the API. Seed from localStorage so the nav paints instantly
  // on reload, then revalidate in the background.
  const itemsKey = user && lang && mark && !hideItemsNav
    ? `items-${user.uid}-${lang}-${mark.id}-${clientId}`
    : null;
  const { data: loadedItems, mutate, isLoading: isLoadingItems } = useSWR(
    itemsKey,
    () => loadItems({ user, lang, mark: mark.id, client: clientId }),
    {
      // Show last-known items immediately, before any network call.
      fallbackData: readItemsCache(itemsKey),
      // Refresh the cache on every successful fetch.
      onSuccess: (data) => writeItemsCache(itemsKey, data),
      // Poll so edits made by other clients (e.g. the MCP server) surface here.
      // SWR's default deep compare avoids re-renders when nothing changed, and
      // refreshWhenHidden defaults false so a backgrounded tab doesn't poll.
      refreshInterval: 8000,
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
      keepPreviousData: true,
    }
  );

  // Load distinct client tags for this user+lang to populate the menu's Client filter.
  const { data: clientTags } = useSWR(
    user && lang && !hideItemsNav ? `itemClientTags-${user.uid}-${lang}` : null,
    () => loadItemClientTags({ user, lang }),
    { revalidateOnFocus: true, revalidateOnReconnect: false }
  );

  const clientList = (() => {
    const tags = clientTags || [];
    // 1 distinct tag: just the solo option (collapsed; "All" is redundant).
    if (tags.length === 1) {
      const solo = clientOptionForId(tags[0]);
      const list: ClientOption[] = [solo];
      if (clientOption.id !== solo.id) list.push(clientOption);
      return list;
    }
    // 0 tags: just "All".
    if (tags.length === 0) {
      const list: ClientOption[] = [ALL_CLIENT];
      if (clientOption.id !== ALL_CLIENT.id) list.push(clientOption);
      return list;
    }
    // 2+ tags: "All" plus each distinct tag.
    const list: ClientOption[] = [ALL_CLIENT];
    const seen = new Set<string>([ALL_CLIENT.id]);
    for (const id of tags) {
      if (!seen.has(id)) {
        list.push(clientOptionForId(id));
        seen.add(id);
      }
    }
    if (!seen.has(clientOption.id)) list.push(clientOption);
    return list;
  })();

  // Listen for item-created messages from editor popup
  useEffect(() => {
    const handleMessage = (event) => {
      if (event.data?.type === 'item-created') {
        mutate(); // Refresh items list
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [mutate]);

  // Load a single item directly when initialItemId is provided (e.g., from URL)
  const { data: directItem, isLoading: isLoadingDirectItem, mutate: mutateDirectItem } = useSWR(
    user && initialItemId ? `item-${user.uid}-${initialItemId}` : null,
    () => getItem({ user, id: initialItemId }),
    {
      refreshInterval: 8000,
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
    }
  );

  // Every recorded content state of the OPEN item, including the ones the help
  // transcript never captured: hand edits, MCP edits, a claimed/shared item's v1.
  // Deliberately unfiltered by the client selector — the point is to show every
  // producer — and deliberately without keepPreviousData, since the key is
  // per-item and the previous item's versions would be a lie during a switch.
  //
  // Keyed on the ITEM's lang, not the filter lang: on a deep-linked /items/[id]
  // the two can disagree mid-sync, and getTaskVersions' where("lang","==") would
  // silently return nothing.
  const selectedItemLang = normalizeLangId(
    items.find(item => item.id === selectedItemId)?.lang
  ) ?? normalizeLangId(lang);
  const itemVersionsKey = user && selectedItemLang && selectedItemId
    ? `item-versions-${user.uid}-${selectedItemLang}-${selectedItemId}`
    : null;
  const { data: itemVersions, mutate: mutateItemVersions } = useSWR(
    itemVersionsKey,
    () => loadTaskVersions({ user, lang: selectedItemLang, itemId: selectedItemId, limit: ITEM_VERSIONS_LIMIT }),
    {
      // Surface versions written by other clients (MCP, the generation worker).
      // Our own writes revalidate immediately from handleUpdateItem.
      refreshInterval: 8000,
      revalidateOnFocus: true,
      revalidateOnReconnect: true,
    }
  );

  // Clear items and selected item when user changes to prevent stale state
  // (and nothing of the previous account's is saved, acknowledged or applied).
  useEffect(() => {
    if (user?.uid) {
      saveQueue.reset();
      markOnView.reset();
      stickyRowRef.current = null;
      routeResolvedRef.current = null;
      setSaveConflict(null);
      setSaveError(null);
      setItems([]);
      clearSelection();
    }
  }, [user?.uid]); // eslint-disable-line react-hooks/exhaustive-deps

  // Popup editor (hideItemsNav) collapses the gallery to just the deep-linked
  // item. The in-app /items/[id] view should NOT collapse the list — the user
  // expects to see all their items with the URL one preselected.
  useEffect(() => {
    if (!hideItemsNav) return;
    if (directItem && initialItemId) {
      setItems([directItem]);
      // Only do the full editor populate on the initial load of this item.
      // Subsequent polled changes to the SAME item are handled by the adopt
      // effect, so we don't clobber in-progress edits on every poll.
      if (selectedItemId !== directItem.id) selectItem(directItem);
    }
  }, [directItem, initialItemId, hideItemsNav, selectedItemId, selectItem]);

  // Sync the language selector to the deep-linked item's lang. Runs in both
  // modes (popup editor + in-app /items/[id]) so the surrounding chrome (form,
  // compile, items-list filter) matches the loaded item. Gated by item id so a
  // later manual change to the nav picker isn't snapped back by this effect.
  const lastSyncedItemIdRef = useRef<string | null>(null);
  // Track the active filter so a user-initiated mark/lang/client change can
  // select the new list's first item. `suppress` marks the programmatic
  // lang-sync below so it isn't mistaken for a user change.
  const prevFilterKeyRef = useRef<string | null>(null);
  const selectFirstPendingRef = useRef(false);
  const suppressFilterSelectRef = useRef(false);
  useEffect(() => {
    if (!directItem || !initialItemId) return;
    if (!setLanguage) return;
    if (lastSyncedItemIdRef.current === initialItemId) return;
    const targetLang = normalizeLangId((directItem as any).lang);
    if (!targetLang) return;
    lastSyncedItemIdRef.current = initialItemId;
    const currentLang = normalizeLangId(lang);
    if (targetLang === currentLang) return;
    const next = findLanguageByNumber(targetLang);
    if (next) {
      suppressFilterSelectRef.current = true;
      setLanguage(next);
    }
  }, [directItem, initialItemId, setLanguage, lang, findLanguageByNumber]);

  // Recompute ordered/filtered items whenever loadedItems, sort, or dateFilter change.
  useEffect(() => {
    if (hideItemsNav && directItem && initialItemId) return;

    // Merge the directly-loaded deep-link item (e.g. a just-claimed item) into
    // the list when the list query hasn't caught up yet, so it appears in the
    // nav immediately instead of after the next revalidation. Dedup by id.
    const base = Array.isArray(loadedItems) ? loadedItems : [];
    // Only merge the deep-linked item when it actually belongs to the active
    // filter — otherwise switching mark/lang would leak the open item into a
    // list it doesn't match (and keep a stale list from clearing).
    const directMatchesFilter = !!directItem && !!initialItemId &&
      normalizeLangId((directItem as any).lang) === normalizeLangId(lang) &&
      Number((directItem as any).mark) === mark?.id &&
      (clientId === 'all' || ((directItem as any).client ?? 'console') === clientId);
    const withDirect = (directMatchesFilter && !base.some(i => i.id === (directItem as any).id))
      ? [directItem, ...base]
      : base;
    // The open item marked on view under the unmarked filter stays, shown green, until
    // the selection or the filter changes (stickyRowRef).
    const sticky = stickyRowRef.current;
    const sourceItems = (sticky && mark?.id === UNMARKED_MARK && sticky.id === selectedItemIdRef.current && !withDirect.some(i => i.id === sticky.id))
      ? [...withDirect, sticky.item]
      : withDirect;

    if (sourceItems.length === 0) {
      setItems([]);
      return;
    }

    // Defensively coerce dateFilter so a malformed localStorage value can't
    // silently filter every item out.
    const dfField = (dateFilter?.field === 'created' || dateFilter?.field === 'updated')
      ? dateFilter.field
      : 'updated';
    const dfFrom = typeof dateFilter?.from === 'number' && Number.isFinite(dateFilter.from) ? dateFilter.from : null;
    const dfTo = typeof dateFilter?.to === 'number' && Number.isFinite(dateFilter.to) ? dateFilter.to : null;
    const filteredItems = (dfFrom === null && dfTo === null)
      ? sourceItems
      : sourceItems.filter(i => {
          // Never hide the open deep-linked item, regardless of date filter.
          if (initialItemId && i.id === initialItemId) return true;
          const ts = Number(i[dfField] || 0);
          if (dfFrom !== null && ts < dfFrom) return false;
          if (dfTo !== null && ts > dfTo) return false;
          return true;
        });

    const dir = sort.direction === 'asc' ? 1 : -1;
    const orderedItems = [...filteredItems].sort((a, b) => {
      if (sort.field === 'name') {
        return dir * String(a.name || '').localeCompare(String(b.name || ''));
      }
      const aTime = Number(a[sort.field] || 0);
      const bTime = Number(b[sort.field] || 0);
      return dir * (aTime - bTime);
    });
    setItems(orderedItems);
  }, [loadedItems, directItem, initialItemId, sort, dateFilter, lang, mark?.id, clientId]);

  // Resolve selection (and load its source) only when the source data changes.
  useEffect(() => {
    if (hideItemsNav && directItem && initialItemId) return;

    // Detect a user-initiated mark/lang filter change so we can select the new
    // list's first item. The programmatic lang-sync (deep-link) sets `suppress`,
    // so it isn't treated as a user change. Client-only changes are excluded:
    // the server filters by lang+mark, so we can't tell a fresh client-filtered
    // list from the stale one by its head — those fall through to keep-or-first.
    const filterKey = `${normalizeLangId(lang)}|${mark?.id}`;
    if (prevFilterKeyRef.current !== null && prevFilterKeyRef.current !== filterKey) {
      stickyRowRef.current = null;
      if (suppressFilterSelectRef.current) {
        suppressFilterSelectRef.current = false;
      } else {
        selectFirstPendingRef.current = true;
        // A filter change by the user resolves the route: the deep link's direct
        // item never comes back on a later poll of an empty list.
        routeResolvedRef.current = initialItemId ?? null;
      }
    }
    prevFilterKeyRef.current = filterKey;
    // A different deep link arms its own first resolution.
    if (routeResolvedRef.current !== null && routeResolvedRef.current !== (initialItemId ?? null)) routeResolvedRef.current = null;
    // The open item was marked on view and left the unmarked list: it stays selected.
    const sticky = stickyRowRef.current;
    if (sticky && sticky.id === selectedItemIdRef.current && !selectFirstPendingRef.current &&
        !(loadedItems ?? []).some((i: any) => i.id === sticky.id)) return;

    const targetItemId = initialItemId ||
      (typeof window !== 'undefined' ? localStorage.getItem(`graffiticode:selected:itemId`) : null);
    const pickItem = (item) => {
      routeResolvedRef.current = initialItemId ?? null;
      if (item.id === selectedItemId) return; // selection unchanged; live sync handles its updates
      selectItem(item);
      // Keep nav/localStorage + URL in sync when the resolved item changes (e.g.
      // after a language switch auto-opens a different item), like
      // handleSelectItem does — but without promoting the /items index to detail.
      broadcastSelection('itemId', item.id, normalizeLangId((item as any).lang ?? lang));
      if (isItemDetailRoute && router.query.id !== item.id) {
        router.replace(`/items/${item.id}`, undefined, { shallow: true });
      }
    };

    if (!loadedItems || loadedItems.length === 0) {
      // A cold deep link whose item the list doesn't have yet (read-after-write
      // lag, e.g. just claimed): show the direct read, but only on the route's
      // first resolution and never over a filter change the user made.
      if (initialItemId && !selectFirstPendingRef.current && routeResolvedRef.current !== initialItemId &&
          directItem && (directItem as any).id === initialItemId) {
        pickItem(directItem);
        return;
      }
      // Empty list: clear the code/form views when there's nothing to preserve
      // (no deep-link) or the user filtered into an empty list. Read-after-write
      // lag on a deep-link keeps the open item until the list catches up.
      if (!initialItemId || selectFirstPendingRef.current) {
        selectFirstPendingRef.current = false;
        clearSelection();
      }
      return;
    }

    // User changed the mark/lang/client filter → select the first item of the
    // new list. Wait until loadedItems reflects the new filter: keepPreviousData
    // shows the prior list briefly, and the server filters by lang+mark, so the
    // head item matches the active filter once the fresh list arrives.
    if (selectFirstPendingRef.current) {
      const head = loadedItems[0];
      const listIsFresh = normalizeLangId((head as any).lang) === normalizeLangId(lang)
        && Number((head as any).mark) === mark?.id;
      if (!listIsFresh) return;
      selectFirstPendingRef.current = false;
      pickItem(head);
      return;
    }

    if (targetItemId) {
      const matchingItem = loadedItems.find(item => item.id === targetItemId);
      if (matchingItem) {
        pickItem(matchingItem);
        return;
      }
      // A deep-linked item (e.g. just-claimed) may not be in the list query yet
      // due to read-after-write lag, even though a direct getItem already has it.
      // Select the directly-loaded item and DO NOT fall back to loadedItems[0] —
      // that would hijack the selection (and rewrite the URL via pickItem) to a
      // different, older item. Wait for directItem / list revalidation instead.
      if (initialItemId) {
        if (directItem && directItem.id === initialItemId) {
          pickItem(directItem);
        }
        return;
      }
    }
    const first = loadedItems[0];
    if (first) pickItem(first);
  }, [loadedItems, initialItemId, directItem, lang, mark?.id, clientId]);

  const toggleItemsPanel = useCallback(() => {
    const newState = !isItemsPanelCollapsed;
    setIsItemsPanelCollapsed(newState);
    if (typeof window !== 'undefined') {
      localStorage.setItem('graffiticode:itemsPanelCollapsed', newState.toString());
    }
  }, [isItemsPanelCollapsed]);

  const toggleEditorPanel = useCallback(() => {
    const newState = !isEditorPanelCollapsed;
    setIsEditorPanelCollapsed(newState);
    if (typeof window !== 'undefined') {
      localStorage.setItem('graffiticode:editorPanelCollapsed', newState.toString());
    }
  }, [isEditorPanelCollapsed]);

  const toggleFormPanel = useCallback(() => {
    const newState = !isFormPanelCollapsed;
    setIsFormPanelCollapsed(newState);
    if (typeof window !== 'undefined') {
      localStorage.setItem('graffiticode:formPanelCollapsed', newState.toString());
    }
  }, [isFormPanelCollapsed]);

  const toggleAssetsPanel = useCallback(() => {
    const newState = !isAssetsPanelCollapsed;
    setIsAssetsPanelCollapsed(newState);
    if (typeof window !== 'undefined') {
      localStorage.setItem('graffiticode:assetsPanelCollapsed', newState.toString());
    }
  }, [isAssetsPanelCollapsed]);

  const handleCreateItem = async () => {
    if (isCreatingItem) return;
    setIsCreatingItem(true);
    try {
      const newItem = await createItem({
        user,
        lang,
        name: "unnamed",
        taskId: null,
        mark: mark?.id || 1,
        help: "[]",
        isPublic: false,
        client: clientId === 'all' ? 'console' : clientId
      });
      if (newItem) {
        setItems(prevItems => [newItem, ...prevItems]);
        // Keep the SWR cache in sync so subsequent sort/filter changes see the new item.
        mutate(prev => (prev ? [newItem, ...prev] : prev), { revalidate: false });
        // Nothing to load: the empty pane is the item, editable at once.
        selectItem(newItem);
        broadcastSelection('itemId', newItem.id, normalizeLangId((newItem as any).lang ?? lang));
        // Mirror handleSelectItem URL handling so initialItemId follows the
        // new item; otherwise the selection-resolution effect snaps back to
        // the previously deep-linked item.
        if (router.pathname === '/items' || router.pathname === '/items/') {
          router.push(`/items/${newItem.id}`, undefined, { shallow: true });
        } else if (isItemDetailRoute && router.query.id !== newItem.id) {
          router.replace(`/items/${newItem.id}`, undefined, { shallow: true });
        }
      }
    } catch (error) {
      console.error("Failed to create item:", error);
    } finally {
      setIsCreatingItem(false);
    }
  };

  // A save's response for `itemId` (metadata saves here, content saves from the
  // queue): the banner, the preview reload and the list and cache rows.
  const mergeSaveResult = (itemId: string, result: any, { contentChanged, evict = false }: { contentChanged: boolean; evict?: boolean }) => {
    if (selectedItemIdRef.current === itemId && contentChanged && result?.taskId) {
      // The version row committed with the save (or before updateItem returned),
      // so one revalidate brings it into the transcript without waiting on a poll.
      mutateItemVersions();
      // A new version's write through the current connection: a failure or a
      // skip (no connection) raises the banner; any other outcome clears it.
      const write = result.lastWrite;
      setRetryWriteError(null);
      setWriteBanner(write && write.taskId === result.taskId && describeWriteProblem(write, brandName)
        ? { itemId, taskId: result.taskId }
        : null);
    }
    // A new version of a connectable item was written through the current
    // connection before updateItem returned. The preview may already have
    // loaded that version's (not yet stored) result, so reload it.
    if (contentChanged && result?.lastWrite?.status === 'ok' && result.lastWrite.taskId === result.taskId) {
      window.dispatchEvent(new CustomEvent(ITEM_RUN_EVENT, { detail: { itemId } }));
    }
    const merge = (list) => {
      if (!list) return list;
      if (evict) return list.filter(item => item.id !== itemId);
      return list.map(item => (item.id === itemId ? { ...item, ...result } : item));
    };
    setItems(prev => merge(prev));
    // Keep the SWR cache in sync so the client-side sort/filter recompute
    // (which derives from `loadedItems`) sees the latest values.
    mutate(prev => merge(prev), { revalidate: false });
  };

  // Metadata saves from the list (rename, mark, visibility, app). Content goes
  // through the save queue.
  const handleUpdateItem = async ({ itemId, name, taskId, mark: newMark, help, isPublic, client: newClient, upstreamLangs: newUpstreamLangs, source, label }: { itemId: string; name?: any; taskId?: any; mark?: any; help?: any; isPublic?: any; client?: any; upstreamLangs?: string[]; source?: string; label?: string }) => {
    // Prevent updates with stale item IDs - check both items array and ensure we have a valid user
    const currentItem = items.find(item => item.id === itemId);
    if (!itemId || !currentItem || !user?.uid || items.length === 0) {
      return;
    }
    const isMarkChanging = newMark !== undefined && currentItem.mark !== newMark;
    const currentFilterMark = mark?.id;
    const isClientChanging = newClient !== undefined && (currentItem.client ?? 'console') !== newClient;
    const evict =
      (isMarkChanging && currentFilterMark && newMark !== currentFilterMark) ||
      (isClientChanging && clientId !== 'all' && newClient !== clientId);
    try {
      const result = await updateItem({ user, id: itemId, name, taskId, mark: newMark, help, isPublic, client: newClient, upstreamLangs: newUpstreamLangs, source, label });
      if (!result) return;
      mergeSaveResult(itemId, result, { contentChanged: taskId !== undefined && taskId !== currentItem.taskId, evict: Boolean(evict) });
      if (isMarkChanging) {
        if (Number(newMark) === UNMARKED_MARK) {
          // Unmark: what this tab marked no longer applies. The open item stays
          // unmarked until it is reopened (its new unmark is observed, not markable).
          markOnView.forget(itemId);
          const applied = appliedRef.current;
          if (applied && applied.id === itemId) applied.observedSeq = Math.max(applied.observedSeq, unmarkSeqOf(result));
        }
        if (stickyRowRef.current?.id === itemId) stickyRowRef.current = null;
        mutateKey(unmarkedLangsKey(user?.uid));
      }

      // A mark change can come back with a different task (a repost): live sync
      // compares it with what is shown and loads it if it is newer.
      if (isMarkChanging && !evict && selectedItemIdRef.current === itemId) setSyncTick(t => t + 1);

      // If we removed the current selected item, select the item at the same index
      if (evict && selectedItemIdRef.current === itemId) {
        const currentIndex = items.findIndex(item => item.id === itemId);
        const remainingItems = items.filter(item => item.id !== itemId);
        if (remainingItems.length > 0) {
          const nextItem = remainingItems[Math.min(currentIndex, remainingItems.length - 1)];
          selectItem(nextItem);
          // Persist so SWR refetch doesn't override
          broadcastSelection('itemId', nextItem.id, normalizeLangId((nextItem as any).lang ?? lang));
        } else {
          clearSelection();
        }
      }
      return result;
    } catch (error) {
      console.error("Failed to update item:", error);
    }
  };

  // The server's current copy of the open item, from the list or the direct read.
  const serverItemFor = (id: string | null): any =>
    (id && Array.isArray(loadedItems) && loadedItems.find((i: any) => i.id === id)) ||
    (id && directItem && (directItem as any).id === id ? directItem : null);

  // The item's last own save confirmed by the server: a poll at or below it is
  // not a remote change, even when the editor didn't move to it (more typing came
  // after that save).
  const ownSavedRef = useRef(new Map<string, { revision: number; updated: number }>());

  // A load held back while the item's saves were pending: drop it if the saves
  // made it stale, offer it if the editor holds newer edits, else show it.
  const reconcileDeferred = (itemId: string) => {
    const deferred = deferredLoadRef.current;
    if (deferred && deferred.item.id === itemId) {
      deferredLoadRef.current = null;
      const applied = appliedRef.current;
      const own = ownSavedRef.current.get(itemId);
      const stillNewer = isNewerThanApplied(deferred.item, applied) &&
        (!own || !applied || isNewerThanApplied(deferred.item, { ...applied, revision: own.revision, updated: own.updated }));
      const current = deferred.epoch === editorEpochRef.current && selectedItemIdRef.current === itemId && userRef.current?.uid === deferred.uid;
      if (stillNewer && current) {
        if (editorDirtyRef.current) setRemoteUpdateAvailable(true);
        else applyLoaded(deferred.item, deferred.src);
      }
    }
    setSyncTick(t => t + 1);
  };

  // What the save queue reports.
  saveEventRef.current = (e: SaveQueueEvent) => {
    switch (e.type) {
    case "saved": {
      const { itemId, draft, result } = e;
      const contentChanged = draft.baseRevision !== null && result.savedRevision > draft.baseRevision;
      const prevOwn = ownSavedRef.current.get(itemId);
      const savedUpdated = Number(result.savedUpdated) || 0;
      if (!prevOwn || result.savedRevision > prevOwn.revision || (result.savedRevision === prevOwn.revision && savedUpdated > prevOwn.updated)) {
        ownSavedRef.current.set(itemId, { revision: result.savedRevision, updated: savedUpdated });
      }
      // The editor shows this save's content only if it is still the open item
      // and nothing was typed after it.
      const applied = appliedRef.current;
      if (applied && applied.id === itemId && selectedItemIdRef.current === itemId &&
          editSeqRef.current === draft.editSeq && result.savedRevision >= applied.revision) {
        appliedRef.current = { ...applied, taskId: result.savedTaskId, revision: result.savedRevision, updated: Math.max(applied.updated, savedUpdated) };
        // An older load in flight would bring older source back.
        const pending = pendingLoadRef.current;
        if (pending && pending.item.id === itemId && pending.revision <= result.savedRevision) {
          loadTokenRef.current += 1;
          pendingLoadRef.current = null;
        }
      }
      setSaveError(prev => (prev?.itemId === itemId ? null : prev));
      // The list row takes what the server answered (its current head).
      mergeSaveResult(itemId, result.item, { contentChanged });
      mutateKey(unmarkedLangsKey(userRef.current?.uid));
      break;
    }
    case "failed":
      setSaveError({ itemId: e.itemId, stopped: false });
      break;
    case "stopped":
      setSaveError({ itemId: e.itemId, stopped: true });
      if (selectedItemIdRef.current === e.itemId) editorDirtyRef.current = true;
      reconcileDeferred(e.itemId);
      break;
    case "conflict":
      if (selectedItemIdRef.current === e.itemId) {
        // The draft stays in the editor until the user chooses.
        editorDirtyRef.current = true;
        setSaveConflict({ itemId: e.itemId, currentRevision: e.currentRevision });
        setSaveError(prev => (prev?.itemId === e.itemId ? null : prev));
      } else {
        // The user moved on and the editor no longer holds this draft: the
        // newer content stays, and nothing more of the old draft is sent.
        console.warn(`Save of ${e.itemId} conflicted with a newer revision; local draft dropped.`);
        saveQueue.discard(e.itemId);
      }
      reconcileDeferred(e.itemId);
      break;
    case "drained":
      reconcileDeferred(e.itemId);
      break;
    }
  };

  const handleSelectItem = (itemId) => {
    const item = items.find(i => i.id === itemId);
    if (item) {
      selectItem(item, { explicit: true });
      broadcastSelection('itemId', item.id, normalizeLangId((item as any).lang ?? lang));
      if (router.pathname === '/items' || router.pathname === '/items/') {
        // From index → first selection promotes URL to detail; preserve back to /items.
        router.push(`/items/${item.id}`, undefined, { shallow: true });
      } else if (isItemDetailRoute && router.query.id !== item.id) {
        router.replace(`/items/${item.id}`, undefined, { shallow: true });
      }
    }
  };

  // The pane edits the selected item only once that item's own content is shown.
  const paneReady = Boolean(selectedItemId) && selectedItemId === appliedItemId;

  // Queue the open item's local edits (lib/save-queue.ts).
  useEffect(() => {
    if (!paneReady || !user?.uid || !editorDirtyRef.current) return;
    const selectedItem = items.find(item => item.id === selectedItemId);
    if (!selectedItem) return;
    if (saveQueue.stopped(selectedItemId)) return; // waits for the user's choice
    const draftTaskId = taskId || selectedItem.taskId;
    if (!draftTaskId) return; // nothing to save until the editor posts a task
    const fields = {
      taskId: draftTaskId,
      help: JSON.stringify(editorHelp),
      upstreamLangs,
    };
    const persistedUpstream = Array.isArray(selectedItem.upstreamLangs) ? selectedItem.upstreamLangs : [];
    const persistedHelp = typeof selectedItem.help === "string" ? selectedItem.help : JSON.stringify(selectedItem.help ?? []);
    const changed =
      selectedItem.taskId !== draftTaskId ||
      persistedHelp !== fields.help ||
      JSON.stringify(persistedUpstream) !== JSON.stringify(upstreamLangs);
    editorDirtyRef.current = false;
    if (!changed || saveQueue.isPending(selectedItemId, fields)) return;
    // The local edit is being saved, so a pending remote-update prompt is moot;
    // a remote commit since our base comes back as a conflict.
    setRemoteUpdateAvailable(false);
    // Consume the provenance: it describes THIS taskId change, so a later
    // metadata-only save must not inherit it.
    const source = versionSourceRef.current;
    const label = versionLabelRef.current;
    versionSourceRef.current = undefined;
    versionLabelRef.current = undefined;
    saveQueue.enqueue(selectedItemId, { ...fields, source, label }, editSeqRef.current, appliedRef.current?.revision ?? 0);
  }, [taskId, editorHelp, selectedItemId, user?.uid, upstreamLangs, paneReady]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live-sync the open item: when a poll shows the server ahead of what the
  // editor shows (lib/open-item.ts), load it if the editor is clean, or offer a
  // reload if it holds local edits. Nothing loads while the item's saves are
  // pending; the queue reconciles when it drains.
  useEffect(() => {
    if (!selectedItemId || !user?.uid) return;
    const serverItem = serverItemFor(selectedItemId);
    if (!serverItem) return;
    if (!saveQueue.isDrained(selectedItemId)) return;
    const applied = appliedRef.current;
    if (!applied || applied.id !== selectedItemId) {
      // The selection's own load failed or was cancelled: try again.
      if (!pendingLoadRef.current && !loadRetryRef.current.timer) startLoad(serverItem);
      return;
    }
    const own = ownSavedRef.current.get(selectedItemId);
    const newer = isNewerThanApplied(serverItem, applied) &&
      (!own || isNewerThanApplied(serverItem, { ...applied, revision: own.revision, updated: own.updated }));
    if (!newer) {
      // Already shown, but its acknowledgement hasn't gone through.
      // A poll observes the item's unmark; only the unmark this tab may mark (set by a
      // load or an explicit reopen) is marked here: the retry of a mark that failed.
      // An Unmark from elsewhere leaves it unmarked until it's reopened.
      const seq = unmarkSeqOf(serverItem);
      if (revisionOf(serverItem) === applied.revision) {
        applied.observedSeq = Math.max(applied.observedSeq, seq);
        if (isUnmarked(serverItem) && seq === applied.markableSeq) markShown(serverItem, applied.revision, seq);
      }
      return;
    }
    const pending = pendingLoadRef.current;
    if (pending && pending.item.id === selectedItemId && pending.revision >= revisionOf(serverItem)) return;
    if (loadRetryRef.current.timer) return; // a failed load's backoff is running
    if (editorDirtyRef.current) {
      // Local unsaved edits — don't overwrite; let the user choose to reload.
      setRemoteUpdateAvailable(true);
      return;
    }
    startLoad(serverItem);
  }, [loadedItems, directItem, selectedItemId, appliedItemId, user?.uid, syncTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Show the server's newest copy of the open item, discarding local edits: the
  // reload prompt's Reload, and the conflict prompt's Load remote.
  const reloadOpenItem = useCallback(async () => {
    const id = selectedItemIdRef.current;
    const u = userRef.current;
    if (!id || !u) return;
    saveQueue.discard(id);
    setSaveConflict(null);
    setSaveError(prev => (prev?.itemId === id ? null : prev));
    setRemoteUpdateAvailable(false);
    editorDirtyRef.current = false;
    let fresh: any = null;
    try {
      fresh = await getItem({ user: u, id });
    } catch (err) {
      console.error("Failed to read the item:", err);
    }
    fresh = fresh || serverItemFor(id);
    if (fresh && selectedItemIdRef.current === id) startLoad(fresh, { force: true });
  }, [loadedItems, directItem, saveQueue, startLoad]); // eslint-disable-line react-hooks/exhaustive-deps

  // The conflict prompt's Keep mine: the editor's content replaces the revision the
  // prompt named, and marks it green (if it was unmarked) only if that save commits.
  // A fresh read supplies the unmark; if the head moved past the named revision (an
  // MCP edit while the prompt was open), that edit is shown as a fresh conflict
  // instead of being overwritten. The save itself stays conditional on the named one.
  const keepMine = useCallback(async () => {
    const conflict = saveConflict;
    const id = selectedItemIdRef.current;
    const u = userRef.current;
    if (!conflict || conflict.itemId !== id || !u || !taskId) return;
    let current: any;
    try {
      current = await getItem({ user: u, id });
    } catch (err) {
      console.error("Failed to read the item:", err);
      return;
    }
    if (!current || selectedItemIdRef.current !== id) return;
    const head = revisionOf(current);
    if (conflict.currentRevision !== head) {
      setSaveConflict({ itemId: id, currentRevision: head });
      return;
    }
    setSaveConflict(null);
    setRemoteUpdateAvailable(false);
    editorDirtyRef.current = false;
    saveQueue.keepMine(id, conflict.currentRevision, unmarkSeqOf(current), {
      taskId,
      help: JSON.stringify(editorHelp),
      upstreamLangs,
    }, editSeqRef.current);
  }, [saveConflict, taskId, editorHelp, upstreamLangs, saveQueue]);

  const retrySave = useCallback(() => {
    const id = selectedItemIdRef.current;
    if (!id) return;
    setSaveError(null);
    saveQueue.resume(id);
  }, [saveQueue]);

  // Marking revalidates what shows the squares and dots.
  ackSettledRef.current = (id: string) => {
    mutate();
    if (directItem && (directItem as any).id === id) mutateDirectItem();
    mutateKey(unmarkedLangsKey(userRef.current?.uid));
  };

  // A row's square (lib/marks.ts): empty while unmarked, green once marked here.
  const rowSquareOf = useCallback((item: any) =>
    rowSquare(item, (id, revision, seq) => markOnView.isMarked(id, revision, seq), revisionOf),
  [markOnView]);

  // Opening another item drops the banner for the previous one.
  useEffect(() => {
    setWriteBanner(prev => (prev && prev.itemId !== selectedItemId ? null : prev));
    setRetryWriteError(null);
  }, [selectedItemId]);

  useEffect(() => {
    const onRun = (e: any) => {
      if (e?.detail?.itemId === selectedItemId) setPreviewRun(n => n + 1);
    };
    window.addEventListener(ITEM_RUN_EVENT, onRun);
    return () => window.removeEventListener(ITEM_RUN_EVENT, onRun);
  }, [selectedItemId]);

  // The preview's context: the item, its task, the language, the connection,
  // the viewer and the run. The form is keyed by it, so any change mounts a
  // new iframe, and State's snapshot follows it (lib/preview-snapshot).
  const previewConnectionId = viewConnectionId(items.find(i => i.id === selectedItemId), taskId) ?? null;
  const previewKey = previewContextKey({
    itemId: selectedItemId,
    taskId,
    lang: String(lang ?? ""),
    connectionId: previewConnectionId,
    audience: user?.uid ?? null,
    previewRun,
  });
  const { snapshot: previewSnapshot, inspection: previewInspection } = usePreviewSnapshot(previewKey);
  const [ storedPreviewTab, setPreviewTab ] = useLocalStorage(PREVIEW_TAB_STORAGE_KEY, "Form");
  const previewTab = normalizePreviewTab(storedPreviewTab);

  // Each visit to a context is its own instance: A → B → A is a new one.
  const previewInstance = usePreviewInstance(previewKey);
  // The form reports an edit for the instance it was mounted in.
  const setFormData = useCallback((data: unknown) => setFormEntry({ instance: previewInstance, data }), [previewInstance]);

  // Forward form edits, compiled, to a window that asked for them (an opener
  // or an editor host); elsewhere the result was always discarded, so nothing
  // is compiled. Bound to the preview instance: an edit from another item, or
  // from an earlier visit to this one, is never compiled, and a result is
  // posted only if its instance is still shown. Inspecting State never
  // compiles.
  useFormForwarding({
    instance: previewInstance,
    entry: formEntry,
    enabled: !!user && !!taskId,
    getTarget: () => ({ window: openerWindowRef.current || window.opener, origin: editorOrigin.current }),
    compile: (data) => compile({ user, id: taskId, data, buildLayerCount: upstreamLangs.length }),
    post: (target, compiledData) => {
      const message = {
        type: 'data-updated',
        itemId: selectedItemId,
        data: compiledData
      };
      try {
        (target.window as Window).postMessage(message, target.origin as string);
      } catch (e) {
        console.error('[Gallery] data-updated postMessage failed:', e);
      }
    },
  });

  if (!user) {
    return (
      <div className="flex flex-col items-center justify-center h-[calc(100vh-100px)]">
        <SignIn
          label="Sign in to continue"
        />
        <p className="mt-4 text-sm text-gray-600 text-center max-w-sm">
          New here? Create a free account by signing in with an Ethereum wallet. No blockchain fees required.
        </p>
      </div>
    );
  }

  const bannerItem = writeBanner ? items.find(i => i.id === writeBanner.itemId) : null;
  const bannerWrite = bannerItem?.lastWrite?.taskId === writeBanner?.taskId ? bannerItem?.lastWrite : null;
  const bannerProblem = writeBanner && writeBanner.itemId === selectedItemId ? describeWriteProblem(bannerWrite, brandName) : null;
  const bannerRetry = canRetryWrite(bannerProblem, bannerWrite, bannerItem?.connectionId);

  const handleRetryWrite = async () => {
    if (!writeBanner) return;
    const { itemId } = writeBanner;
    setRetryingWrite(true);
    setRetryWriteError(null);
    try {
      const result = await retryItemWrite({ user, id: itemId });
      if (result) {
        setItems(prev => prev.map(item => (item.id === itemId ? { ...item, ...result } : item)));
        mutate(prev => prev?.map(item => (item.id === itemId ? { ...item, ...result } : item)), { revalidate: false });
        if (result.lastWrite?.status === 'ok' && result.lastWrite.taskId === result.taskId) {
          setWriteBanner(null);
          window.dispatchEvent(new CustomEvent(ITEM_RUN_EVENT, { detail: { itemId } }));
        } else if (result.lastWrite?.taskId) {
          setWriteBanner({ itemId, taskId: result.lastWrite.taskId });
        }
      }
    } catch (err) {
      setRetryWriteError(String(err?.response?.errors?.[0]?.message || err?.message || err));
    } finally {
      setRetryingWrite(false);
    }
  };

  const writeBannerView = bannerProblem && (
    <div role="alert" className="flex items-start justify-between gap-2 border-b border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 flex-none">
      <div className="min-w-0 break-words">
        <span className="font-semibold">{bannerProblem.headline}:</span>{' '}
        <span title={bannerWrite?.message || undefined}>{bannerProblem.text}</span>
        {retryWriteError && <div className="mt-1 text-red-700">{retryWriteError}</div>}
        <div className="mt-1 flex items-center gap-2">
          {bannerRetry && (
            <button
              type="button"
              onClick={handleRetryWrite}
              disabled={retryingWrite}
              className="rounded-none border border-red-300 bg-white px-2 py-0.5 font-semibold text-red-800 hover:bg-red-100 disabled:opacity-50"
            >
              {retryingWrite ? 'Retrying…' : 'Retry'}
            </button>
          )}
          <Link href="/settings" className="underline hover:text-red-900">Connection settings</Link>
        </div>
      </div>
      <button
        type="button"
        title="Dismiss"
        onClick={() => { setWriteBanner(null); setRetryWriteError(null); }}
        className="text-red-400 hover:text-red-600 flex-none"
      >
        <XMarkIcon className="h-4 w-4" />
      </button>
    </div>
  );

  return (
    <div className="flex flex-col h-[calc(100vh-64px)] w-full">
      {/* System alert banner */}
      {systemAlert && (
        <div className="bg-red-50 border-b border-red-200 px-4 py-3 flex items-center justify-between flex-none">
          <span className="text-sm text-red-700">{systemAlert}</span>
          <button
            onClick={() => { dismissedAlertRef.current = systemAlert; setSystemAlert(null); }}
            className="ml-4 text-red-400 hover:text-red-600 flex-none"
          >
            <XMarkIcon className="h-5 w-5" />
          </button>
        </div>
      )}
      {/* Main content area */}
      <div className="flex grow w-full overflow-hidden">
        {/* Assets panel */}
        <div
          className={classNames(
            "flex-none border border-gray-200 border-r-0 rounded-none",
            isAssetsPanelCollapsed ? "h-10" : "h-[calc(100vh-90px)]"
          )}
          style={{ width: isAssetsPanelCollapsed ? 40 : assetsPanelWidth }}
        >
          <div className="flex justify-between items-center p-2 border-b border-gray-200">
            <span className={classNames(
              "text-sm font-medium text-gray-700",
              isAssetsPanelCollapsed && "hidden"
            )}>Assets</span>
            <button
              className="text-gray-400 hover:text-gray-500 focus:outline-none"
              title={isAssetsPanelCollapsed ? "Expand assets panel" : "Collapse assets panel"}
              onClick={toggleAssetsPanel}>
              {isAssetsPanelCollapsed ? (
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
                </svg>
              ) : (
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
                </svg>
              )}
            </button>
          </div>
          <div className={classNames(
            isAssetsPanelCollapsed && "hidden",
            "h-[calc(100%-42px)] overflow-auto"
          )}>
            <ImageGallery />
          </div>
        </div>
        {/* Resize bar for Assets panel */}
        {!isAssetsPanelCollapsed ? (
          <div
            className="flex-none w-1 bg-gray-300 hover:bg-gray-400 cursor-col-resize transition-colors relative mx-px"
            onPointerDown={(e) => {
              e.preventDefault();
              let isDragging = false;
              let holdTimeout = null;

              const target = e.currentTarget;
              target.setPointerCapture(e.pointerId);

              const startX = e.clientX;
              const startWidth = assetsPanelWidth;

              const handlePointerMove = (moveEvent) => {
                if (!isDragging) return;

                const delta = moveEvent.clientX - startX;
                const newWidth = Math.max(120, Math.min(450, startWidth + delta));

                setAssetsPanelWidth(newWidth);

                if (typeof window !== 'undefined') {
                  localStorage.setItem('graffiticode:assetsPanelWidth', newWidth.toString());
                }
              };

              const handlePointerUp = () => {
                if (holdTimeout) {
                  clearTimeout(holdTimeout);
                  holdTimeout = null;
                }
                isDragging = false;
                target.releasePointerCapture(e.pointerId);
                target.removeEventListener('pointermove', handlePointerMove);
                target.removeEventListener('pointerup', handlePointerUp);
                target.removeEventListener('pointercancel', handlePointerUp);
              };

              target.addEventListener('pointermove', handlePointerMove);
              target.addEventListener('pointerup', handlePointerUp);
              target.addEventListener('pointercancel', handlePointerUp);

              holdTimeout = setTimeout(() => {
                isDragging = true;
              }, 200);
            }}
            title="Drag to resize horizontally"
          >
            <div className="absolute inset-y-0 -left-1 -right-1 flex items-center justify-center">
              <div className="h-16 w-1 bg-gray-400 rounded-full opacity-50"></div>
            </div>
          </div>
        ) : (
          <div className="flex-none w-1 mx-px" />
        )}
        {/* ItemsNav panel with collapse functionality */}
        {!hideItemsNav && (
        <>
        <div
          className={classNames(
            "flex-none border border-gray-200 border-r-0 rounded-none",
            isItemsPanelCollapsed ? "h-10" : "h-[calc(100vh-90px)]"
          )}
          style={{ width: isItemsPanelCollapsed ? 40 : itemsPanelWidth }}
        >
          <div className="flex justify-between items-center p-2 border-b border-gray-200">
            <div className={classNames(
              "flex items-center gap-2",
              isItemsPanelCollapsed && "hidden"
            )}>
              <span className="text-sm font-medium text-gray-700">Items</span>
              {setMark && setClient && setSort && setDateFilter && (
                <ItemsHeaderMenu
                  mark={mark}
                  setMark={setMark}
                  client={clientOption}
                  setClient={setClient}
                  clientList={clientList}
                  sort={sort}
                  setSort={setSort}
                  dateFilter={dateFilter}
                  setDateFilter={setDateFilter}
                />
              )}
            </div>
            <button
              className="text-gray-400 hover:text-gray-500 focus:outline-none"
              title={isItemsPanelCollapsed ? "Expand items panel" : "Collapse items panel"}
              onClick={toggleItemsPanel}>
              {isItemsPanelCollapsed ? (
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
                </svg>
              ) : (
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
                </svg>
              )}
            </button>
          </div>
          {!isItemsPanelCollapsed && (
            <div className="mt-2">
              <button
                onClick={handleCreateItem}
                disabled={isCreatingItem}
                className="flex items-center justify-start w-full py-1 px-3 hover:bg-green-50 disabled:opacity-50 transition-colors leading-6"
                title="Create new item"
              >
                <PlusIcon className="h-4 w-4 text-gray-600" />
              </button>
            </div>
          )}
          {!isItemsPanelCollapsed && (
            <div className="h-[calc(100%-84px)] overflow-auto">
              {isLoadingItems && items.length === 0 ? (
                <div className="flex items-center justify-center h-full">
                  <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-gray-900"></div>
                </div>
              ) : (
                <ItemsNav
                  ref={itemsNavRef}
                  items={items}
                  selectedItemId={selectedItemId}
                  onSelectItem={handleSelectItem}
                  onUpdateItem={handleUpdateItem}
                  rowSquareOf={rowSquareOf}
                  onRefresh={() => mutate()}
                  panelWidth={itemsPanelWidth}
                />
              )}
            </div>
          )}
        </div>
        {/* Resize bar for Items panel */}
        {!isItemsPanelCollapsed ? (
          <div
            className="flex-none w-1 bg-gray-300 hover:bg-gray-400 cursor-col-resize transition-colors relative mx-px"
            onPointerDown={(e) => {
              e.preventDefault();
              let isDragging = false;
              let holdTimeout = null;

              const target = e.currentTarget;
              target.setPointerCapture(e.pointerId);

              const startX = e.clientX;
              const startWidth = itemsPanelWidth;

              const handlePointerMove = (moveEvent) => {
                if (!isDragging) return;

                const delta = moveEvent.clientX - startX;
                const newWidth = Math.max(120, Math.min(400, startWidth + delta));

                setItemsPanelWidth(newWidth);

                if (typeof window !== 'undefined') {
                  localStorage.setItem('graffiticode:itemsPanelWidth', newWidth.toString());
                }
              };

              const handlePointerUp = () => {
                if (holdTimeout) {
                  clearTimeout(holdTimeout);
                  holdTimeout = null;
                }
                isDragging = false;
                target.releasePointerCapture(e.pointerId);
                target.removeEventListener('pointermove', handlePointerMove);
                target.removeEventListener('pointerup', handlePointerUp);
                target.removeEventListener('pointercancel', handlePointerUp);
              };

              target.addEventListener('pointermove', handlePointerMove);
              target.addEventListener('pointerup', handlePointerUp);
              target.addEventListener('pointercancel', handlePointerUp);

              holdTimeout = setTimeout(() => {
                isDragging = true;
              }, 200);
            }}
            title="Drag to resize horizontally"
          >
            <div className="absolute inset-y-0 -left-1 -right-1 flex items-center justify-center">
              <div className="h-16 w-1 bg-gray-400 rounded-full opacity-50"></div>
            </div>
          </div>
        ) : (
          <div className="flex-none w-1 mx-px" />
        )}
        </>
        )}
        <div className="flex flex-col grow overflow-hidden">
          <div
               ref={containerRef}
               className={classNames(
               hideEditor ? "block" : "flex flex-col lg:flex-row",
               "gap-4 lg:gap-0",
               "w-full",
               "h-[calc(100vh-90px)]",
               "overflow-hidden"
               )}>
            <div
              ref={editorPanelRef}
              className={classNames(
                "relative ring-0 border border-gray-200 lg:border-r-0 rounded-none",
                "order-2 lg:order-1",
                isEditorPanelCollapsed ? "h-10" : "lg:h-full",
                !isEditorPanelCollapsed && "lg:min-h-[300px]",
                !isEditorPanelCollapsed && !isFormPanelCollapsed && "overflow-auto"
              )}
              style={{
                width: isEditorPanelCollapsed ? '40px' :
                       isFormPanelCollapsed ? 'calc(100% - 16px)' :
                       window.innerWidth >= 1024 ? `${editorPanelWidth}%` : '100%',
                height: isEditorPanelCollapsed ? '40px' :
                        window.innerWidth < 1024 && isFormPanelCollapsed ? 'calc(100% - 56px)' :
                        window.innerWidth < 1024 && !isFormPanelCollapsed ? `calc(${100 - previewPanelHeight}% - 16px)` : undefined,
                minHeight: !isEditorPanelCollapsed && window.innerWidth < 1024 && !isFormPanelCollapsed ? '100px' : undefined,
                minWidth: !isEditorPanelCollapsed && !isFormPanelCollapsed && window.innerWidth >= 1024 ? '200px' : undefined,
                maxWidth: !isEditorPanelCollapsed && !isFormPanelCollapsed && window.innerWidth >= 1024 ?
                  `calc(80% - ${!hideItemsNav ? (isItemsPanelCollapsed ? 25 : 110) : 0}px)` : undefined
              }}
            >
              <div className="flex justify-between items-center p-2 border-b border-gray-200">
                <span className={classNames(
                  "text-sm font-medium text-gray-700",
                  isEditorPanelCollapsed && "hidden"
                )}>Edit</span>
                <button
                  className="text-gray-400 hover:text-gray-500 focus:outline-none"
                  title={isEditorPanelCollapsed ? "Expand edit panel" : "Collapse edit panel"}
                  onClick={toggleEditorPanel}>
                  {isEditorPanelCollapsed ? (
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                      <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
                    </svg>
                  ) : (
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
                    </svg>
                  )}
                </button>
              </div>
              {isFormPanelCollapsed && !isEditorPanelCollapsed && writeBannerView}
              {saveConflict && saveConflict.itemId === selectedItemId && !isEditorPanelCollapsed ? (
                <div className="flex items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
                  <span>This item changed elsewhere since your last save. Your edits aren&apos;t saved.</span>
                  <span className="flex gap-1">
                    <button type="button" onClick={reloadOpenItem} className="rounded-none border border-amber-400 bg-white px-2 py-0.5 font-semibold text-amber-800 hover:bg-amber-100">
                      Load remote
                    </button>
                    <button type="button" onClick={keepMine} className="rounded-none border border-amber-400 bg-white px-2 py-0.5 font-semibold text-amber-800 hover:bg-amber-100">
                      Keep mine
                    </button>
                  </span>
                </div>
              ) : saveError && saveError.itemId === selectedItemId && !isEditorPanelCollapsed ? (
                <div className="flex items-center justify-between gap-2 border-b border-red-300 bg-red-50 px-3 py-1.5 text-xs text-red-800">
                  <span>{saveError.stopped ? "Your edits couldn\u2019t be saved." : "Saving failed; retrying\u2026"}</span>
                  {saveError.stopped && (
                    <button type="button" onClick={retrySave} className="rounded-none border border-red-400 bg-white px-2 py-0.5 font-semibold text-red-800 hover:bg-red-100">
                      Retry
                    </button>
                  )}
                </div>
              ) : remoteUpdateAvailable && !isEditorPanelCollapsed && (
                <div className="flex items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
                  <span>This item was updated elsewhere.</span>
                  <button
                    type="button"
                    onClick={reloadOpenItem}
                    className="rounded-none border border-amber-400 bg-white px-2 py-0.5 font-semibold text-amber-800 hover:bg-amber-100"
                  >
                    Reload
                  </button>
                </div>
              )}
              <div
                ref={editorRef}
                className={classNames(
                  isEditorPanelCollapsed && "hidden",
                  "overflow-hidden"
                )}
                style={{ height: 'calc(100% - 42px)' }}
              >
              {items.length === 0 ? (
                <div className="flex h-full items-center justify-center text-sm text-gray-400 select-none">
                  No item selected
                </div>
              ) : !paneReady ? (
                // The selected item's content hasn't arrived: nothing here is editable.
                <div className="flex h-full items-center justify-center">
                  {selectedItemId ? <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-gray-900"></div> : null}
                </div>
              ) : (
              <Editor
                key={`${appliedItemId}:${editorEpoch}`}
                accessToken={accessToken}
                taskId={taskId}
                lang={lang}
                mark={mark}
                setTaskId={editorCallbacks.setTaskId}
                setUpstreamLangs={editorCallbacks.setUpstreamLangs}
                onLoadTaskFromHelp={editorCallbacks.onLoadTaskFromHelp}
                height="100%"
                onCodeChange={editorCallbacks.onCodeChange}
                onHelpChange={editorCallbacks.onHelpChange}
                onCompileError={() => {}}
                onError={(msg) => { dismissedAlertRef.current = null; setSystemAlert(msg); }}
                initialCode={editorCode}
                initialHelp={editorHelp}
                itemId={selectedItemId}
                itemVersions={itemVersions}
              />
              )}
              </div>
            </div>
            {/* Vertical resize bar between editor and preview (desktop) */}
            {!isEditorPanelCollapsed && !isFormPanelCollapsed && (
              <div
                className="hidden lg:block w-1 bg-gray-300 hover:bg-gray-400 cursor-col-resize transition-colors relative lg:order-2 mx-px"
                onPointerDown={(e) => {
                e.preventDefault();
                let isDragging = false;
                let holdTimeout = null;

                // Capture the pointer to ensure we get all events
                const target = e.currentTarget;
                target.setPointerCapture(e.pointerId);

                const handlePointerMove = (moveEvent) => {
                  // Only act after hold timeout
                if (!isDragging || !containerRef.current) return;

                  const rect = containerRef.current.getBoundingClientRect();
                  const x = moveEvent.clientX - rect.left;
                const containerWidth = rect.width;

                // Calculate new width percentage for editor
                const minEditorWidth = 200;
                const minPreviewWidth = 200;
                const maxEditorX = containerWidth - minPreviewWidth;

                const newEditorX = Math.max(minEditorWidth, Math.min(maxEditorX, x));
                const editorWidthPercent = Math.min(80, Math.max(20, (newEditorX / containerWidth) * 100));

                setEditorPanelWidth(editorWidthPercent);

                if (typeof window !== 'undefined') {
                  localStorage.setItem('graffiticode:editorPanelWidth', editorWidthPercent.toString());
                }
                };

                const handlePointerUp = () => {
                if (holdTimeout) {
                    clearTimeout(holdTimeout);
                    holdTimeout = null;
                  }
                isDragging = false;
                target.releasePointerCapture(e.pointerId);
                target.removeEventListener('pointermove', handlePointerMove);
                target.removeEventListener('pointerup', handlePointerUp);
                target.removeEventListener('pointercancel', handlePointerUp);
                };

                // Attach listeners to the target element
                target.addEventListener('pointermove', handlePointerMove);
                target.addEventListener('pointerup', handlePointerUp);
                target.addEventListener('pointercancel', handlePointerUp);

                // Start drag after holding for 200ms
                  holdTimeout = setTimeout(() => {
                    isDragging = true;
                  }, 200);
                }}
                title="Drag to resize horizontally"
              >
                <div className="absolute inset-y-0 -left-1 -right-1 flex items-center justify-center">
                  <div className="h-16 w-1 bg-gray-400 rounded-full opacity-50"></div>
                </div>
              </div>
            )}
            {/* Spacer to maintain gap when drag bar is hidden */}
            {(isEditorPanelCollapsed || isFormPanelCollapsed) && (
              <div className="hidden lg:block w-1 lg:order-2 mx-px" />
            )}
            <div
              ref={previewPanelRef}
              className={classNames(
                "relative ring-0 border border-gray-300 lg:border-l-0 rounded-none",
                "order-1 lg:order-5",
                isFormPanelCollapsed ? "h-10" : "lg:h-full",
                !isFormPanelCollapsed && "lg:min-h-[200px]",
                !isFormPanelCollapsed && "overflow-hidden",
                !isFormPanelCollapsed && !isEditorPanelCollapsed && "lg:resize-none",
                "flex flex-col"
              )}
              style={{
                width: isFormPanelCollapsed ? '40px' :
                       isEditorPanelCollapsed ? 'calc(100% - 56px)' :
                       window.innerWidth >= 1024 ? `calc(${100 - editorPanelWidth}% - 16px)` : '100%',
                height: isFormPanelCollapsed ? '40px' :
                        window.innerWidth < 1024 && isEditorPanelCollapsed ? 'calc(100% - 56px)' :
                        window.innerWidth < 1024 && !isEditorPanelCollapsed ? `${previewPanelHeight}%` : undefined,
                minWidth: !isFormPanelCollapsed && window.innerWidth >= 1024 ? '200px' : undefined,
                maxWidth: !isFormPanelCollapsed && window.innerWidth >= 1024 ?
                  `calc(100vw - ${!hideItemsNav ? (isItemsPanelCollapsed ? 50 : 220) : 0}px - 280px)` : undefined,
                minHeight: !isFormPanelCollapsed && window.innerWidth < 1024 && !isEditorPanelCollapsed ? '100px' : undefined,
                maxHeight: !isFormPanelCollapsed && window.innerWidth < 1024 && !isEditorPanelCollapsed ? 'calc(100% - 116px)' : undefined
              }}
            >
              <div className="flex justify-between items-center p-2 border-b border-gray-200">
                <span className={classNames(
                  "text-sm font-medium text-gray-700",
                  isFormPanelCollapsed && "hidden"
                )}>Preview</span>
                <button
                  className="text-gray-400 hover:text-gray-500 focus:outline-none"
                  title={isFormPanelCollapsed ? "Expand preview panel" : "Collapse preview panel"}
                  onClick={toggleFormPanel}>
                  {isFormPanelCollapsed ? (
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
                    </svg>
                  ) : (
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
                      <path strokeLinecap="round" strokeLinejoin="round" d="m8.25 4.5 7.5 7.5-7.5 7.5" />
                    </svg>
                  )}
                </button>
              </div>
              <PreviewTabBar tab={previewTab} setTab={setPreviewTab} hidden={isFormPanelCollapsed} />
              {!isFormPanelCollapsed && writeBannerView}
              <div className={classNames(
                isFormPanelCollapsed && "hidden",
                "min-h-0 flex-1 overflow-auto"
              )}>
              {items.length === 0 ? (
                <div className="flex h-full items-center justify-center text-sm text-gray-400 select-none">
                  No item selected
                </div>
              ) : (
              <PreviewTabPanes
                tab={previewTab}
                form={
                  <FormView
                    key={previewInstance}
                    id={taskId}
                    lang={lang}
                    connectionId={previewConnectionId}
                    height="100%"
                    className="h-full w-full p-2"
                    setData={setFormData}
                    setNewTask={() => {}}
                    inspection={previewInspection}
                  />
                }
                state={<StatePanel snapshot={previewSnapshot} />}
              />
              )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
