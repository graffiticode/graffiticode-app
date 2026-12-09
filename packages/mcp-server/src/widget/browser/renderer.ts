/**
 * The shared widget renderer — one implementation for both hosts.
 *
 * A tool result arrives via the host adapter. If its language has a native bundle,
 * we dynamic-import it and mount the component (proven to work in the sandbox).
 * Otherwise we render a substantive content card from the data we already hold —
 * never a bare "click here" link, which OpenAI rejects as a "static frame with no
 * meaningful interaction".
 *
 * Not compiled by tsc (browser-only) — bundled by scripts/build-widget.mjs.
 */
import type { HostAdapter, ToolResult } from "./host.js";
import { contentHeight } from "./measure.js";
import {
  contentToMarkdown,
  describeItem,
  isTerminalStatus,
  isRecord,
  mergeToolPayload,
  normalizeLang,
  type ItemContent,
} from "../../item-content.js";

// Re-exported because tests/widget-contract.test.ts imports it from here, and the
// widget's payload contract is the thing that test exists to pin.
export { mergeToolPayload };

// Injected by the HTML generator: the origin serving /widget/lang/<id>.mjs.
declare const __MCP_ORIGIN__: string;
// Injected by the HTML generator: this widget code's build id (widgetBuildId),
// sent on every beacon as `wv` so a host's cached old widget can be told apart.
declare const __WIDGET_BUILD__: string;
// Injected by the HTML generator: which languages have a native bundle.
declare const __NATIVE__: string[];
// Injected by the HTML generator: languages framed from their own /form origin
// (the CSP's frameDomains), and those origins.
declare const __FRAMED__: { id: string; origin: string }[];

interface LangModule {
  styles: string;
  mount: (el: HTMLElement, data: unknown) => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string
): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

/**
 * How long to sit on "Loading…" before saying something truthful instead.
 *
 * Not a cancellation — the host keeps its subscription open and a result arriving
 * later still renders. This only bounds how long the panel is allowed to claim it
 * is loading when nothing has arrived.
 */
const FIRST_RESULT_DEADLINE_MS = 20_000;

/** How long a native component gets to draw something before the card takes over. */
const EMPTY_MOUNT_GRACE_MS = 1_500;

/**
 * How long a framed page gets to say its assessment came up (`preview-ready`)
 * before the card takes over. Generous: the frame loads the page, compiles and
 * signs the item, then loads Learnosity's SDK and authenticates.
 */
const FRAME_READY_DEADLINE_MS = 20_000;

/** How many activities one framed page may have signed (its Form signs once per mount, and again when stale). */
const MAX_FRAME_SIGNS = 16;

/** A framed page's height. Its View reports none, so it scrolls inside this. */
const FRAME_HEIGHT_PX = 600;

/**
 * How long a ready result may wait for its hydration before we say so.
 *
 * A host can deliver a ready result before its `_meta` (the hydration carrying
 * `data`, the links and the `render_id`). This is NOT a deadline: past it we send
 * one `nohydration` diagnostic and keep listening, because a delivery at six
 * seconds must still render. Only a hydrated result settles the widget.
 */
const HYDRATION_WAIT_MS = 5_000;

/** Whether a ready result carries the widget hydration (the item's data). */
export function isHydrated(sc: Record<string, unknown>): boolean {
  return sc.data !== undefined;
}

export function startRenderer(host: HostAdapter): void {
  const root = document.getElementById("content")!;
  // Latched only by a TERMINAL result. The previous `done` latch fired on the
  // FIRST result of any kind, and render_item returns { status: "generating" }
  // whenever its own 45s poll deadline expires — so a slow generation showed
  // "Generating…" and then permanently ignored the `ready` result that followed.
  // That contradicted ExtAppsHost's own contract, which promises delivery "again
  // whenever it changes", and made a slow item unrecoverable without a reload.
  let settled = false;
  let sawResult = false;
  // An unhydrated ready result is waiting for its hydration: the diagnostic
  // timer, and whether it already fired (so the eventual outcome says `late`).
  let hydrationTimer: ReturnType<typeof setTimeout> | null = null;
  let hydrationLate = false;
  // Undoes a pending framed render (its listener and deadline), so a later
  // result can't be overwritten by an earlier frame's verdict.
  let cancelFrame: (() => void) | null = null;

  host.onTheme((theme) => document.body.classList.toggle("dark", theme === "dark"));

  host.onToolResult((r) => {
    sawResult = true;
    if (settled) return;
    const sc = mergeToolPayload(r);
    const status = typeof sc.status === "string" ? sc.status : undefined;
    // Only a FINISHED result settles: a failure, or a ready result WITH its
    // hydration. A ready result whose `_meta` hasn't arrived renders a provisional
    // card and leaves the widget listening — settling on it would discard the
    // later delivery that carries the content, which is the only content on
    // screen once the chat stops repeating the item.
    if (isTerminalStatus(status)) {
      if (status === "failed" || isHydrated(sc)) {
        settled = true;
        if (hydrationTimer) clearTimeout(hydrationTimer);
        hydrationTimer = null;
      } else if (!hydrationTimer && !hydrationLate) {
        hydrationTimer = setTimeout(() => {
          hydrationTimer = null;
          if (settled) return;
          hydrationLate = true;
          beacon("nohydration", normalizeLang(sc.language));
        }, HYDRATION_WAIT_MS);
      }
    }
    void render(r);
  });

  // Nothing may end on "Loading…". Two host paths could previously do exactly
  // that, and neither surfaced an error: ExtAppsHost resolves connect() as soon
  // as the handshake succeeds, so a tool result that never arrives leaves the
  // panel untouched; SkybridgeHost polls for 60s and then returns SUCCESSFULLY,
  // making a timeout indistinguishable from a delivery. Bounding it here fixes
  // both at once, and is host-agnostic by construction.
  setTimeout(() => {
    if (sawResult || settled) return;
    renderWaiting();
  }, FIRST_RESULT_DEADLINE_MS);

  function reportHeight(): void {
    host.notifyHeight(contentHeight());
  }

  /**
   * The honest state when NOTHING has arrived. Deliberately not an error and
   * deliberately link-free: this fires only when no result has been delivered, so
   * there is no item id and no view_url to offer — a generating payload carries
   * neither by design. It says the true thing and gets replaced the moment a
   * result lands.
   */
  function renderWaiting(): void {
    const card = el("div", "card");
    card.appendChild(el("div", "card-title", "Still working…"));
    card.appendChild(
      el(
        "div",
        "card-text",
        "This is taking longer than usual. It will appear here when it is ready."
      )
    );
    root.className = "";
    root.replaceChildren(card);
    reportHeight();
  }

  async function render(r: ToolResult): Promise<void> {
    cancelFrame?.();
    cancelFrame = null;
    const sc = mergeToolPayload(r);
    const status = typeof sc.status === "string" ? sc.status : undefined;

    if (status === "generating") return showStatus(sc, "generating");
    if (status === "failed") return showStatus(sc, "failed");

    const lang = normalizeLang(sc.language);
    // Ready but not yet hydrated: show what we have (the name and link) and wait.
    // No boot, no outcome — those belong to the hydrated render that follows.
    if (!isHydrated(sc)) {
      renderCard(sc);
      reportHeight();
      return;
    }
    // This render's id (render_item's per-call `render_id`) rides on every beacon,
    // and the render reports exactly ONE terminal outcome: mounted or card.
    const rid = typeof sc.render_id === "string" ? sc.render_id : undefined;
    const late = hydrationLate;
    let reported = false;
    const outcome = (kind: "mounted" | "card", why?: string): void => {
      if (reported) return;
      reported = true;
      beacon("outcome", lang, why, { outcome: kind, ...(rid ? { rid } : {}), ...(late ? { late: "1" } : {}) });
    };
    const diag = (stage: string, why?: string): void => beacon(stage, lang, why, rid ? { rid } : undefined);
    // The script ran and has a payload. Absence of this in the log means the page
    // never executed — a different problem from a component that fails to draw.
    diag("boot");
    const frameOrigin = framedOriginFor(lang, sc.frame_url, sc.data);
    if (frameOrigin) {
      renderFrame(sc, lang, frameOrigin, outcome, diag);
      return;
    }
    // Set only when a native mount was attempted and failed; renderCard shows it.
    let mountError: string | undefined;
    if (__NATIVE__.includes(lang) && sc.data !== undefined) {
      try {
        const mountPoint = await mountNative(lang, sc.data);
        appendFooterLink(sc);
        reportHeight();
        // A mount can "succeed" and draw nothing: React renders asynchronously,
        // so a component that throws inside its own tree, or simply produces no
        // output for a payload shape it doesn't recognise, resolves this promise
        // and then leaves an empty box. The try/catch below only sees synchronous
        // and import failures.
        //
        // That distinction decides whether a language can be made native safely.
        // Checked on a delay rather than inline so the ordinary path is not slowed
        // waiting to be told it worked; if the box is still empty by then, the
        // content card replaces it. This is what lets a language be added without
        // proving its renderer against every payload first — the worst case is the
        // card it would have shown anyway.
        setTimeout(() => {
          // A component can also "succeed" by printing its own input.
          //
          // Every Form in the family renders the raw payload when it does not
          // recognise the shape, and that output is non-empty, so the emptiness
          // check below waves it through. Measured 2026-09-18 in ChatGPT: a
          // five-question quiz is `data.activity.items[]`, l0180-view has no
          // activity support whatsoever (the string does not appear in the
          // package), and the widget showed a pretty-printed JSON blob where the
          // quiz should be — mounted, beaconed, and useless.
          //
          // Detected generically rather than per language: any view can meet a
          // payload shape it was never given, and the content card is a better
          // answer than a data dump in every one of those cases.
          const text = mountPoint.textContent?.trim() ?? "";
          if (looksLikeDataDump(text)) {
            const why = `${lang} rendered its payload as JSON — the view does not understand this shape`;
            console.warn(`[widget] ${why} — using the card`);
            diag("dump", why);
            renderCard(sc, why);
            reportHeight();
            outcome("card", why);
            return;
          }
          // Nodes are not the same thing as a rendering.
          //
          // L0176 emits Learnosity RESPONSE PLACEHOLDERS — empty
          // `<span class="learnosity-response" data-response-id="…">` that
          // Learnosity's own hosted script fills in. Our sandbox declares no
          // `connectDomains`, so that script can never load and the spans stay
          // empty: one child node, zero text, and a blank box on screen.
          // Measured 2026-09-18 against a real item (Q58dZSOqoSAOBsRJ2frl): the
          // mount produced one child node whose entire text content was "", and
          // it beaconed `mounted` while the user looked at an empty box. There is
          // no test fixture for this — an approximated payload lands in the
          // JSON-dump path instead, which proves nothing — so the guard is what
          // carries it, and the `blank` beacon is how we would see it recur.
          //
          // So a mount must produce something a person can SEE. Images and canvas
          // renders (L0173 charts) legitimately carry no text, hence the element
          // check alongside it.
          const drewSomething =
            text.length > 0 || mountPoint.querySelector("canvas, svg, img, input, button") !== null;
          if (mountPoint.childNodes.length > 0 && drewSomething) {
            diag("mounted");
            outcome("mounted");
            return;
          }
          if (mountPoint.childNodes.length > 0) {
            const why = `${lang} mounted ${mountPoint.childNodes.length} node(s) with nothing visible — needs a host script the sandbox cannot load`;
            console.warn(`[widget] ${why} — using the card`);
            diag("blank", why);
            renderCard(sc, why);
            reportHeight();
            outcome("card", why);
            return;
          }
          const why = `${lang} mounted but produced no output within ${EMPTY_MOUNT_GRACE_MS}ms`;
          console.warn(`[widget] ${why} — using the card`);
          diag("empty", why);
          renderCard(sc, why);
          reportHeight();
          outcome("card", why);
        }, EMPTY_MOUNT_GRACE_MS);
        return;
      } catch (err) {
        // A native mount failure must not leave a blank frame — fall through to
        // the content card, which needs no bundle.
        mountError = `${lang} failed to mount: ${err instanceof Error ? err.message : String(err)}`;
        console.error("[widget] native mount failed:", err);
        diag("error", mountError);
      }
    }
    renderCard(sc, mountError);
    diag("card", mountError);
    reportHeight();
    outcome("card", mountError);
  }

  /**
   * The origin to frame `frameUrl` from, or null to render the usual way.
   *
   * Only for a framed language, only when the URL is on exactly the origin the
   * HTML generator declared for it (the CSP's frameDomains), and only from a
   * sandbox with a real origin: the page posts back to the `origin` it is given,
   * and an opaque "null" origin can't be addressed. And only with the item's data
   * in hand, since the page renders what the widget hands it (renderFrame).
   */
  function framedOriginFor(lang: string, frameUrl: unknown, data: unknown): string | null {
    const framed = (typeof __FRAMED__ !== "undefined" ? __FRAMED__ : []).find((f) => f.id === lang);
    if (!framed || typeof frameUrl !== "string" || data === undefined) return null;
    if (!window.location.origin || window.location.origin === "null") return null;
    try {
      return new URL(frameUrl).origin === framed.origin ? framed.origin : null;
    } catch {
      return null;
    }
  }

  /**
   * Show the card now, load the language's own page hidden behind it, and swap
   * the page in only once it says the assessment is up.
   *
   * Card first because the frame can't be trusted to appear: a host whose CSP
   * has no frame domain (the published ChatGPT app keeps the CSP of its
   * submission snapshot; Claude.ai refuses the frame outright) shows a blocked
   * or empty frame, and nothing in the page can detect that. Showing the frame
   * first made those users stare at a blank box for the whole deadline; now
   * they see the card at once, exactly as before framing existed.
   *
   * The page's View posts `onload` and `data-updated` on mount, before the task
   * loads or Learnosity initializes, so those mean nothing here. Only the Form's
   * `preview-ready` (Learnosity's readyListener) counts, and only from this
   * frame: the message's origin must be the framed origin AND its source this
   * iframe's window. Then the card goes and the frame is revealed IN PLACE: an
   * iframe moved in the DOM reloads, so it is never moved; only its wrapper's
   * `framed-pending` class is dropped. While pending, the wrapper keeps it in
   * the viewport at opacity 0 (Chrome throttles an off-screen or hidden
   * cross-origin frame, which then never reaches ready; see widget-html.ts).
   * `preview-error`, or no answer by the deadline, removes the hidden frame and
   * leaves the card.
   *
   * The page (`/form?source=parent`) fetches nothing: it asks for the item with
   * `preview-awaiting-data`, and the widget answers once with the hydration
   * `data` (the compile envelope, signed for the page's domain) to exactly that
   * frame and origin. That is how a signed-in user's private item renders with no
   * credential in the frame.
   */
  function renderFrame(
    sc: Record<string, unknown>,
    lang: string,
    origin: string,
    outcome: (kind: "mounted" | "card", why?: string) => void,
    diag: (stage: string, why?: string) => void,
  ): void {
    const url = new URL(sc.frame_url as string);
    url.searchParams.set("origin", window.location.origin);
    renderCard(sc);
    const card = root.firstElementChild;
    const holder = el("div", "framed-pending");
    holder.setAttribute("aria-hidden", "true");
    const frame = el("iframe", "framed-content");
    frame.title = (sc.name as string) || "Graffiticode item";
    frame.setAttribute("allow", "clipboard-write");
    frame.tabIndex = -1;
    frame.style.height = `${FRAME_HEIGHT_PX}px`;
    frame.src = url.toString();
    holder.appendChild(frame);
    root.appendChild(holder);
    reportHeight();

    let done = false;
    let handedOver = false;
    const stop = () => {
      done = true;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
    };
    const fallBack = (stage: "frameerror" | "frametimeout", why: string) => {
      stop();
      window.removeEventListener("message", onSign);
      cancelFrame = null;
      console.warn(`[widget] ${why} — keeping the card`);
      diag(stage, why);
      holder.remove();
      reportHeight();
      outcome("card", why);
    };
    function onMessage(event: MessageEvent): void {
      if (done || event.origin !== origin || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!isRecord(msg)) return;
      if (msg.type === "preview-awaiting-data") {
        if (handedOver) return;
        handedOver = true;
        frame.contentWindow?.postMessage({ type: "preview-data", data: sc.data }, origin);
      } else if (msg.type === "preview-ready") {
        stop();
        cancelFrame = null;
        card?.remove();
        holder.classList.remove("framed-pending");
        holder.removeAttribute("aria-hidden");
        frame.removeAttribute("tabindex");
        appendFooterLink(sc);
        reportHeight();
        diag("mounted");
        outcome("mounted");
      } else if (msg.type === "preview-error") {
        fallBack("frameerror", `${lang} framed preview failed: ${String(msg.reason ?? "unknown")}`);
      }
    }
    // The framed page's signing (installation boundary I6). When its Form must
    // sign an activity it resolved (a dynamic row, an unsigned one, a stale
    // request), the page holds no credential and a strict api won't system-sign
    // a browser's request, so it asks this widget: `preview-sign { nonce,
    // activity }`, from exactly this frame and origin. The widget can fetch
    // nothing (connectDomains is empty), so it calls the app-only
    // `sign_preview` tool through the host's bridge; the server signs it with
    // its own identity, statelessly, and the answer goes back to this frame
    // alone as `preview-signed { nonce, result: { status, body } }`. It stays
    // open after `preview-ready` (a stale request is signed again later) and
    // closes with the frame. A bounded number of signings per frame.
    let signs = 0;
    function onSign(event: MessageEvent): void {
      if (!frame.isConnected) {
        window.removeEventListener("message", onSign);
        return;
      }
      if (event.origin !== origin || event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!isRecord(msg) || msg.type !== "preview-sign") return;
      const nonce = msg.nonce;
      if (typeof nonce !== "string" || nonce.length === 0 || nonce.length > 64) return;
      const reply = (result: { status: number; body: unknown }) =>
        frame.contentWindow?.postMessage({ type: "preview-signed", nonce, result }, origin);
      const activity = msg.activity;
      if (!isRecord(activity) || !host.callTool || ++signs > MAX_FRAME_SIGNS) {
        reply({ status: 0, body: null });
        return;
      }
      host.callTool("sign_preview", { activity: { type: activity.type, data: activity.data } })
        .then((sc) => reply({ status: typeof sc?.status === "number" ? sc.status : 0, body: sc?.body ?? null }))
        .catch(() => reply({ status: 0, body: null }));
    }
    window.addEventListener("message", onMessage);
    window.addEventListener("message", onSign);
    const timer = setTimeout(
      () => fallBack("frametimeout", `${lang} framed preview did not report ready within ${FRAME_READY_DEADLINE_MS}ms`),
      FRAME_READY_DEADLINE_MS,
    );
    cancelFrame = stop;
  }

  /**
   * Report where the render got to, via the one outbound call the CSP allows.
   *
   * `connectDomains` is empty by design, so fetch/XHR/beacon APIs are refused
   * before they leave the browser. A dynamic import of our own origin is
   * permitted — it is how the language bundles load — so the import IS the
   * signal, and the server's access log is the readout. Fire and forget: a
   * failed beacon must never affect what the user sees.
   */
  function beacon(stage: string, lang?: string, why?: string, extra?: Record<string, string>): void {
    try {
      const q = new URLSearchParams();
      if (lang) q.set("lang", lang);
      if (why) q.set("why", why.slice(0, 200));
      for (const [k, v] of Object.entries(extra ?? {})) q.set(k, v);
      if (typeof __WIDGET_BUILD__ !== "undefined") q.set("wv", __WIDGET_BUILD__);
      // Test seam: jsdom can't resolve the import below, so tests observe the
      // beacon here. Never set in a real page.
      (globalThis as { __BEACON_SINK__?: (stage: string, q: Record<string, string>) => void })
        .__BEACON_SINK__?.(stage, Object.fromEntries(q));
      void import(
        /* @vite-ignore */ `${__MCP_ORIGIN__}/widget/beacon/${stage}.mjs?${q.toString()}`
      ).catch(() => {});
    } catch {
      /* never let telemetry break a render */
    }
  }

  /**
   * Does this rendered text look like the payload, rather than a rendering of it?
   *
   * Deliberately narrow: it must START like JSON and PARSE as JSON. Prose that
   * merely mentions a brace, or a spreadsheet cell containing `{`, does not
   * qualify — a false positive would replace a working render with a card.
   */
  function looksLikeDataDump(text: string): boolean {
    if (!/^[{[]/.test(text)) return false;
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === "object" && parsed !== null;
    } catch {
      return false;
    }
  }

  async function mountNative(lang: string, data: unknown): Promise<HTMLElement> {
    const mod = (await import(`${__MCP_ORIGIN__}/widget/lang/${lang}.mjs`)) as LangModule;
    const style = el("style");
    style.textContent = mod.styles;
    document.head.appendChild(style);
    root.className = "";
    root.replaceChildren();
    const mountPoint = el("div", "native-content");
    root.appendChild(mountPoint);
    mod.mount(mountPoint, data);
    return mountPoint;
  }

  // --- Fallback content card (non-native languages) -------------------------

  function renderCard(sc: Record<string, unknown>, diagnostic?: string): void {
    const lang = normalizeLang(sc.language);
    const card = el("div", "card");
    card.appendChild(el("div", "card-title", (sc.name as string) || "Your item is ready"));

    const body = cardBody(lang, sc);
    if (body) card.appendChild(body);

    // When we fell back from a native render, SAY SO, on screen.
    //
    // Both fallback paths used to write to console.error/console.warn and then
    // render this card silently. Nobody watching a chat has a console open, and
    // the result is indistinguishable from a language that was never native —
    // which is how a broken renderer sat unnoticed: an L0173 chart drew on
    // mobile and fell back to the card on desktop, and the only difference
    // visible to anyone was that one had a chart in it.
    //
    // The message is deliberately plain about what happened and unalarming about
    // the consequence — the item is fine, the inline preview is not. The
    // technical detail rides along in `title` so hovering gives the cause
    // without putting a stack trace in a chat window.
    if (diagnostic) {
      const note = el("div", "card-note", "Interactive preview unavailable — open it to use the item.");
      note.title = diagnostic;
      card.appendChild(note);
    }

    root.className = "";
    root.replaceChildren(card);
    appendFooterLink(sc, card);
  }

  // Render the shared content model as DOM. The extraction lives in
  // item-content.ts so the tool result's text says the same thing this card does;
  // what stays here is only the markup.
  function cardBody(lang: string, sc: Record<string, unknown>): HTMLElement | null {
    const content: ItemContent = describeItem(lang, sc);

    if (content.kind === "questions") {
      const wrap = el("div", "card-body");
      const n = content.count;
      wrap.appendChild(el("div", "card-text", `${n} question${n === 1 ? "" : "s"}`));
      const list = el("ol", "q-list");
      for (const q of content.shown) {
        const li = el("li");
        li.appendChild(el("div", "q-stim", q.stimulus));
        // A cloze's content is its sentence; without this line the card showed
        // the instruction and nothing to fill in.
        if (q.template) li.appendChild(el("div", "q-template", q.template));
        if (q.options.length) {
          const ul = el("ul", "q-opts");
          for (const o of q.options) {
            ul.appendChild(
              el("li", o.correct ? "correct" : undefined, (o.correct ? "✓ " : "") + o.label)
            );
          }
          li.appendChild(ul);
        }
        list.appendChild(li);
      }
      wrap.appendChild(list);
      return wrap;
    }

    if (content.kind === "table") {
      const wrap = el("div", "card-body");
      // Named only when there is more than one — see contentToMarkdown.
      if (content.sheetName && content.totalSheets > 1) {
        wrap.appendChild(el("div", "card-text", content.sheetName));
      }
      const table = el("table", "card-table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of content.headers) hr.appendChild(el("th", undefined, h));
      thead.appendChild(hr);
      table.appendChild(thead);
      const tbody = el("tbody");
      for (const row of content.rows) {
        const tr = el("tr");
        for (let i = 0; i < content.headers.length; i++) {
          tr.appendChild(el("td", undefined, row[i] ?? ""));
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      const hidden = content.totalRows - content.rows.length;
      if (hidden > 0 || content.totalSheets > 1) {
        wrap.appendChild(el("div", "card-text", "Open it in Graffiticode to see the rest."));
      }
      return wrap;
    }

    // Chart and concept web reuse the plain-text shapes the summary emits; the
    // native bundle renders the real thing when there is one, and this is the
    // readable fallback when there isn't.
    if (content.kind === "chart" || content.kind === "conceptweb") {
      const wrap = el("div", "card-body");
      for (const line of contentToMarkdown(content).split("\n")) {
        if (line.trim()) wrap.appendChild(el("div", "card-text", line.replace(/\*\*/g, "")));
      }
      return wrap;
    }

    if (content.kind === "prose") return el("pre", "card-pre", content.text);
    // The raw dump stays here — a last resort inside a scrollable panel, and the
    // reason contentToMarkdown refuses to put this shape in a chat message.
    if (content.kind === "preview") return el("pre", "card-pre", content.json);
    return el("div", "card-text", "Open it in Graffiticode to view.");
  }

  // --- Shared pieces --------------------------------------------------------

  function appendFooterLink(sc: Record<string, unknown>, container?: HTMLElement): void {
    // Prefer the widget-stamped claim URL (src=widget) so a click here is
    // distinguishable in the funnel both from the link an agent prints (src=chat)
    // and from the app's /form footer (src=footer) — three surfaces, three values.
    // `claim_url` is the fallback for a hydration payload minted before the server
    // carried both; it costs the attribution, not the claim.
    const claimUrl =
      typeof sc.claim_url_widget === "string" ? sc.claim_url_widget :
      typeof sc.claim_url === "string" ? sc.claim_url : undefined;
    const viewUrl = typeof sc.view_url === "string" ? sc.view_url : undefined;
    const label = claimUrl ? "Sign in to save ↗" : viewUrl ? "Open in Graffiticode ↗" : null;
    const url = claimUrl ?? viewUrl;
    if (!label || !url) return;
    const link = el("button", "footer-link", label);
    link.addEventListener("click", () => host.openLink(url));
    (container ?? root).appendChild(link);
  }

  function showStatus(sc: Record<string, unknown>, status: "generating" | "failed"): void {
    const card = el("div", "card");
    if (status === "generating") {
      // Title says "Graffiticode" to distinguish our generation time from the
      // client's prior thinking time — a user seeing 60s total should know that
      // the first 30s was their assistant composing the request, not us.
      card.appendChild(el("div", "card-title", "Graffiticode"));
      // Show the live figure when there is one. A widget host renders THIS card and
      // not the tool result's text, so a counter that only reached `summary` was
      // invisible here — a user watching ChatGPT on 2026-09-09 saw a static "Your
      // item is being created." while the same generation reported
      // "43s, ~2,736 tokens written" to a terminal client.
      //
      // Falls back to the static line rather than showing an empty card: early in a
      // generation there is genuinely nothing to report, and "0s" would be worse
      // than a sentence.
      const progress = typeof sc.progress === "string" ? sc.progress.trim() : "";
      const verb = sc.operation === "update" ? "Updating" : "Generating";
      card.appendChild(
        el(
          "div",
          "card-text",
          progress ? `${verb}… ${progress}` : `${verb}…`
        )
      );
    } else {
      card.appendChild(el("div", "card-title", "Generation failed"));
      card.appendChild(el("div", "card-text", typeof sc.error === "string" ? sc.error : "Something went wrong."));
    }
    root.className = "";
    root.replaceChildren(card);
    reportHeight();
  }
}
