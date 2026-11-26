/**
 * ProseMirror plugin: on-demand AI proofreading rendered INLINE, like
 * LanguageTool.
 *
 * The user selects a passage; a small "✨ Check" button floats near it. Clicking
 * sends the selection to `/api/proofread/:id` (LLM), which returns discrete
 * suggestions. Each suggestion's exact substring is located in the doc and
 * underlined (wavy, coloured by type); clicking an underline shows the reason
 * and an Apply button that swaps in the fix.
 *
 * On-demand (never on keystroke) and read-until-accepted. Runs in the host's
 * ProseMirror instance (bare `prosemirror-*` imports + vite `dedupe`). All
 * callbacks self-guard so a failure can't break the editor.
 *
 * (The floating button is a temporary trigger — it will move into loica's
 * native selection menu once the `selectionMenuItems` seam lands.)
 */
import { Plugin, PluginKey, TextSelection } from "prosemirror-state";
import type { EditorState, Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import type { EditorView } from "prosemirror-view";
import type { Node as PMNode } from "prosemirror-model";
import type { Mode } from "./prompts";
import { detectLang } from "./lang";
import { createStatsSender } from "./stats-client";
import { publishStatus, shortMessage } from "./status";

const STATUS_ID = "ai-proofreader";
const ERROR_TTL_MS = 8000;
const CHANGED_MESSAGE = "The text changed while checking. Run it again.";

export const proofreadPluginKey = new PluginKey<DecorationSet>("ai-proofread");

const MIN_CHARS = 12;
// Keep in sync with MAX_CHARS in proofread.ts — checked here too so an oversized
// selection fails instantly with a number instead of after a round trip.
const MAX_CHARS = 3000;
// Server timeout is 120s (OLLAMA_TIMEOUT_MS); leave slack so its error arrives first.
const CLIENT_TIMEOUT_MS = 150_000;

// Cache LLM rewrites by exact selection text so re-checking an unchanged passage
// is instant (no call). Capped, module-level (shared for the page's lifetime).
const proofreadCache = new Map<string, string>();
function cacheSet(key: string, val: string) {
  proofreadCache.set(key, val);
  if (proofreadCache.size > 200) {
    const first = proofreadCache.keys().next().value;
    if (first !== undefined) proofreadCache.delete(first);
  }
}

interface Edit {
  wrong: string;
  fix: string;
  why: string;
  type: string;
  /** "en" / "es" of the checked passage, or null; labels the outcome counters. */
  lang: string | null;
  /** Document text under the underline when it was drawn. */
  covered: string;
}

// AI suggestions are ALWAYS the Loica purple, drawn as a solid line over a
// faint wash, so the user can tell them apart at a glance from LanguageTool's
// dotted scarlet / tawny / blue lines.

// ── selection serialisation + offset → PM position ──────────────────────────

interface Seg { textStart: number; pmFrom: number; len: number }

/**
 * Serialise ONLY the selection [from, to] to plain text, recording an offset →
 * PM-position map for each text run (block breaks become "\n"). Offsets are in
 * the selection's own coordinate space — exactly what the diff below produces.
 */
function selectionToText(doc: PMNode, from: number, to: number): { text: string; segs: Seg[] } {
  const segs: Seg[] = [];
  let text = "";
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText && node.text) {
      const a = Math.max(pos, from);
      const b = Math.min(pos + node.text.length, to);
      if (b > a) {
        const slice = node.text.slice(a - pos, b - pos);
        segs.push({ textStart: text.length, pmFrom: a, len: slice.length });
        text += slice;
      }
      return false;
    }
    if (node.isBlock && text.length > 0 && !text.endsWith("\n")) text += "\n";
    return true;
  });
  return { text, segs };
}

function offsetToPos(segs: Seg[], offset: number): number | null {
  for (const s of segs) {
    if (offset >= s.textStart && offset < s.textStart + s.len) {
      return s.pmFrom + (offset - s.textStart);
    }
  }
  return null;
}

/** The checked text and which of its copies was selected: `index` of `count`. */
interface Passage { text: string; index: number; count: number }

/** Offsets in a serialised document where `text` starts, one per copy. */
function copiesOf(full: { text: string; segs: Seg[] }, text: string): number[] {
  const starts: number[] = [];
  for (let at = full.text.indexOf(text); at >= 0; at = full.text.indexOf(text, at + 1)) {
    if (offsetToPos(full.segs, at) !== null) {
      starts.push(at);
    }
  }

  return starts;
}

/** Describe the passage selected at `from`, so it can be found again later. */
function passageAt(doc: PMNode, text: string, from: number): Passage {
  const full = selectionToText(doc, 0, doc.content.size);
  const copies = copiesOf(full, text);
  const index = copies.findIndex((at) => offsetToPos(full.segs, at)! >= from);

  return { text, index, count: copies.length };
}

/**
 * Segments of the "being checked" highlight, while it still covers the checked
 * text. It follows local edits, but not a whole-document replace.
 */
function pendingSegs(state: EditorState, text: string): Seg[] | null {
  // One piece per block the highlight spans.
  const pieces =
    proofreadPluginKey.getState(state)?.find(undefined, undefined, (s) => s.aiPending) ?? [];
  if (pieces.length === 0) {
    return null;
  }

  const from = Math.min(...pieces.map((d) => d.from));
  const to = Math.max(...pieces.map((d) => d.to));
  const live = selectionToText(state.doc, from, to);

  return live.text === text ? live.segs : null;
}

/**
 * Find the checked passage in the document as it is now and return its segments,
 * or null when it cannot be told apart for certain. The highlight answers first.
 * Without it, the same copy is picked by order, which only holds while the number
 * of copies is unchanged: "[A] [A]" with the second edited leaves nothing to pick.
 */
function locatePassage(state: EditorState, passage: Passage): Seg[] | null {
  const highlighted = pendingSegs(state, passage.text);
  if (highlighted) {
    return highlighted;
  }

  const full = selectionToText(state.doc, 0, state.doc.content.size);
  const copies = copiesOf(full, passage.text);
  if (passage.index < 0 || copies.length !== passage.count) {
    return null;
  }

  // Crop the document's segments to the passage, with offsets relative to it.
  const start = copies[passage.index];
  const end = start + passage.text.length;
  return full.segs.flatMap((s) => {
    const from = Math.max(s.textStart, start);
    const to = Math.min(s.textStart + s.len, end);
    if (to <= from) {
      return [];
    }
    return [{ textStart: from - start, pmFrom: s.pmFrom + (from - s.textStart), len: to - from }];
  });
}

type Range = { from: number; to: number };

/**
 * Where the suggestion is now. Positions move with every edit, so they are read
 * from the live decoration instead of being remembered. Null once the underline
 * is gone or its text differs, in which case there is nothing safe to replace.
 */
function liveRange(state: EditorState, edit: Edit): Range | null {
  const [deco] =
    proofreadPluginKey.getState(state)?.find(undefined, undefined, (s) => s.aiEdit === edit) ?? [];
  // Not compared with `wrong`: the model reads an empty paragraph as one line
  // break, while the document text under the underline has two.
  if (!deco || state.doc.textBetween(deco.from, deco.to, "\n") !== edit.covered) {
    return null;
  }

  return { from: deco.from, to: deco.to };
}

interface DiffPart { value: string; added?: boolean; removed?: boolean }

/** Split into words / whitespace / punctuation runs (tokens). */
function tokenize(s: string): string[] {
  return s.match(/\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Minimal token-level diff (LCS) — self-contained so the extension needs no
 * host dependency beyond ProseMirror. Returns jsdiff-shaped parts.
 */
function wordDiff(a: string, b: string): DiffPart[] {
  const A = tokenize(a), B = tokenize(b);
  const n = A.length, m = B.length;
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: Array<{ value: string; kind: "eq" | "add" | "rem" }> = [];
  const push = (value: string, kind: "eq" | "add" | "rem") => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.value += value;
    else out.push({ value, kind });
  };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { push(A[i], "eq"); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { push(A[i], "rem"); i++; }
    else { push(B[j], "add"); j++; }
  }
  while (i < n) { push(A[i], "rem"); i++; }
  while (j < m) { push(B[j], "add"); j++; }
  return out.map((p) => ({
    value: p.value,
    added: p.kind === "add" || undefined,
    removed: p.kind === "rem" || undefined,
  }));
}

interface Change { offset: number; len: number; wrong: string; fix: string; type: string; why: string }

/**
 * Classify a change from its wrong→fix pattern — no LLM call, so it adds zero
 * latency. Labels are always English (UI language), independent of the text's
 * own language. Covers the common cases; falls back to a generic label.
 */
function classify(wrong: string, fix: string): { type: string; why: string } {
  const isPunct = (x: string) => /^[^\p{L}\p{N}\s]+$/u.test(x);
  const strip = (x: string) => x.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (!fix) return { type: "redundant", why: "Unnecessary word" };
  if (isPunct(wrong) && isPunct(fix)) return { type: "punctuation", why: "Punctuation" };
  const single = !/\s/.test(wrong) && !/\s/.test(fix);
  if (single) {
    if (wrong.toLowerCase() === fix.toLowerCase()) return { type: "capitalization", why: "Capitalization" };
    if (strip(wrong) === strip(fix)) return { type: "accent", why: "Accent mark" };
    return { type: "spelling", why: "Spelling" };
  }
  return { type: "clarity", why: "Clearer phrasing" };
}

/**
 * Word-diff the original selection against the LLM rewrite and reduce it to
 * discrete changes: each has the exact offset+length of the wrong span in the
 * selection, its replacement, and a heuristic type/reason. Order-independent;
 * pure insertions (no span to underline) are skipped for now.
 */
function diffToChanges(selText: string, improved: string): Change[] {
  const parts = wordDiff(selText, improved);
  const changes: Change[] = [];
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p.added && !p.removed) {
      off += p.value.length;
      continue;
    }
    // Gather a contiguous run of added/removed parts into one change hunk.
    let removed = "", added = "";
    const start = off;
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      if (parts[i].removed) removed += parts[i].value;
      else added += parts[i].value;
      i++;
    }
    i--; // the for-loop's ++ re-lands on the next unchanged part
    const lead = removed.length - removed.trimStart().length;
    const wrong = removed.trim();
    const fix = added.trim();
    if (wrong) {
      const { type, why } = classify(wrong, fix);
      changes.push({ offset: start + lead, len: wrong.length, wrong, fix, type, why });
    }
    off = start + removed.length;
  }
  return changes;
}

/** Turn located changes into non-overlapping inline decorations. */
function changesToDecorations(doc: PMNode, segs: Seg[], changes: Change[], lang: string | null): DecorationSet {
  const max = doc.content.size;
  const decos: Decoration[] = [];
  for (const c of changes) {
    try {
      const rawFrom = offsetToPos(segs, c.offset);
      const rawLast = offsetToPos(segs, c.offset + c.len - 1);
      if (rawFrom == null || rawLast == null) continue;
      const from = Math.max(0, Math.min(rawFrom, max));
      const to = Math.max(0, Math.min(rawLast + 1, max));
      if (to <= from) continue;
      decos.push(
        Decoration.inline(
          from,
          to,
          { class: "ai-proofread-issue" },
          {
            aiEdit: {
              wrong: c.wrong,
              fix: c.fix,
              why: c.why,
              type: c.type,
              lang,
              covered: doc.textBetween(from, to, "\n"),
            },
          },
        ),
      );
    } catch {
      /* skip a bad change */
    }
  }
  try {
    return DecorationSet.create(doc, decos);
  } catch {
    return DecorationSet.empty;
  }
}

// ── click-to-apply popover ───────────────────────────────────────────────────

let activePopover: HTMLElement | null = null;

// Outcome counters for the open editor; null for anonymous share-link viewers.
let statsSender: ReturnType<typeof createStatsSender> | null = null;

function closePopover() {
  if (activePopover) {
    activePopover.remove();
    activePopover = null;
    document.removeEventListener("mousedown", onDocMouseDown, true);
    document.removeEventListener("scroll", closePopover, true);
  }
}
function onDocMouseDown(e: MouseEvent) {
  if (activePopover && !activePopover.contains(e.target as Node)) closePopover();
}

const ICON_DISMISS =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6.25"/><path d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5"/></svg>';

/** Gap between the chip and the flagged text. */
const CHIP_GAP_PX = 6;

/**
 * Compact suggestion chip, same look as LanguageTool's spelling chip:
 *
 *    ┌─────────────────┐
 *    │ fix text   ⊗    │   click the text to apply, ⊗ to ignore
 *    └─────────────────┘
 *    wrong text
 *
 * The reason ("Clearer phrasing", ...) is a tooltip, not body copy.
 */
function openPopover(
  view: EditorView,
  edit: Edit,
  locate: () => Range | null,
  onIgnore: () => void,
) {
  closePopover();
  const opened = locate();
  if (!opened) {
    return;
  }

  const pop = document.createElement("div");
  pop.className = "ai-proofread-popover";

  const apply = document.createElement("button");
  apply.type = "button";
  apply.className = "ai-proofread-main";
  apply.textContent = edit.fix || "Remove";
  apply.title = edit.why;
  apply.addEventListener("click", () => {
    const range = locate();
    closePopover();
    if (!range) {
      return;
    }

    try {
      view.dispatch(view.state.tr.insertText(edit.fix, range.from, range.to));
      statsSender?.track("accepted", edit.lang);
    } catch { /* ignore */ }
    view.focus();
  });

  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "ai-proofread-icon";
  dismiss.title = "Ignore this suggestion";
  dismiss.setAttribute("aria-label", "Ignore this suggestion");
  dismiss.innerHTML = ICON_DISMISS;
  dismiss.addEventListener("click", () => {
    statsSender?.track("dismissed", edit.lang);
    closePopover();
    onIgnore();
  });

  pop.append(apply, dismiss);
  document.body.appendChild(pop);

  // Sit above the text; flip below when there is no room at the top.
  const coords = view.coordsAtPos(opened.from);
  const rect = pop.getBoundingClientRect();
  const above = coords.top - rect.height - CHIP_GAP_PX;
  pop.style.top = `${above >= 0 ? above : coords.bottom + CHIP_GAP_PX}px`;
  pop.style.left = `${Math.max(8, Math.min(coords.left, window.innerWidth - rect.width - 8))}px`;

  activePopover = pop;
  document.addEventListener("mousedown", onDocMouseDown, true);
  document.addEventListener("scroll", closePopover, true);
}

// ── check runner (triggered from the selection menu) ─────────────────────────

const busyViews = new WeakSet<EditorView>();

/** Brief toast near the selection — the only feedback now that there's no button. */
function flash(view: EditorView, msg: string) {
  try {
    // Default: centre-top, where a transient notice is expected. Anchor to the
    // selection only when its end is genuinely on screen — the end of a long
    // selection is normally scrolled past the fold, and following it there puts
    // the notice at the bottom edge, far from where the user is looking.
    let left = window.innerWidth / 2, top = 80;
    try {
      const c = view.coordsAtPos(view.state.selection.to);
      if (c.bottom >= 0 && c.bottom <= window.innerHeight - 48) {
        left = c.left; top = c.bottom + 8;
      }
    } catch { /* fall back to centre-top */ }
    const t = document.createElement("div");
    t.textContent = msg;
    // `coordsAtPos` returns viewport coordinates, and the end of a long
    // selection is usually scrolled past the bottom of the window — so clamp
    // into view. Unclamped, the "selection is too long" warning rendered below
    // the fold and the action looked like it did nothing at all.
    Object.assign(t.style, {
      position: "fixed",
      left: `${Math.min(Math.max(left, 8), Math.max(8, window.innerWidth - 220))}px`,
      top: `${Math.min(Math.max(top, 8), Math.max(8, window.innerHeight - 48))}px`,
      maxWidth: "min(320px, calc(100vw - 24px))",
      zIndex: "1600", padding: "4px 10px", fontSize: "12px", lineHeight: "1.35",
      background: "var(--fg, #111)", color: "var(--bg, #fff)",
      borderRadius: "8px", boxShadow: "0 2px 8px rgba(0,0,0,0.2)", pointerEvents: "none",
    } as CSSStyleDeclaration);
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 1800);
  } catch { /* ignore */ }
}

// ── pending state (pulse + spinner chip) ─────────────────────────────────────

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const s = document.createElement("style");
  s.textContent = `
@keyframes ai-proofread-pulse { 0%,100% { background: color-mix(in srgb, #7b5cd6 8%, transparent); } 50% { background: color-mix(in srgb, #7b5cd6 26%, transparent); } }
.ai-proofread-issue {
  --ai-c: var(--color-purple, #5E409D);
  text-decoration-line: underline;
  text-decoration-style: solid;
  text-decoration-color: var(--ai-c);
  text-decoration-thickness: 2px;
  text-underline-offset: 3px;
  text-decoration-skip-ink: none;
  background-color: color-mix(in srgb, var(--ai-c) 10%, transparent);
  border-radius: var(--radius-xs, 4px);
  cursor: pointer;
  transition: background-color 120ms ease;
}
.ai-proofread-issue:hover { background-color: color-mix(in srgb, var(--ai-c) 22%, transparent); }
.ai-proofread-popover {
  position: fixed; z-index: 2000; display: flex; align-items: center; gap: 2px; padding: 3px;
  max-width: min(360px, 92vw); font-size: 13px;
  background: var(--bg, #fff); color: var(--fg, #111);
  border: 1px solid var(--border, #ccc); border-radius: 10px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
}
.ai-proofread-popover button {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 26px; min-width: 26px; padding: 0 6px; border: none; border-radius: 7px;
  background: none; color: inherit; font: inherit; cursor: pointer;
}
.ai-proofread-popover button:hover { background: color-mix(in srgb, var(--fg, #111) 8%, transparent); }
.ai-proofread-popover .ai-proofread-main { padding: 3px 8px; font-weight: 500; text-align: left; }
.ai-proofread-popover .ai-proofread-icon { flex: none; opacity: 0.6; }
.ai-proofread-popover .ai-proofread-icon:hover { opacity: 1; }
.ai-proofread-pending { animation: ai-proofread-pulse 1.1s ease-in-out infinite; border-radius: 3px; }
@keyframes ai-proofread-spin { to { transform: rotate(360deg); } }
.ai-proofread-spinner { display:inline-block; width:11px; height:11px; border:2px solid currentColor; border-top-color: transparent; border-radius:50%; animation: ai-proofread-spin .7s linear infinite; }
.ai-proofread-chip { position:fixed; z-index:1600; padding:4px 11px; font-size:12px; display:inline-flex; align-items:center; gap:7px; background: var(--fg,#111); color: var(--bg,#fff); border-radius:999px; box-shadow:0 2px 10px rgba(0,0,0,0.22); pointer-events:none; }
`;
  document.head.appendChild(s);
}

/** Pulsing highlight over the passage being checked (multi-line aware). */
function pendingDecos(doc: PMNode, from: number, to: number): DecorationSet {
  try {
    const highlight = Decoration.inline(from, to, { class: "ai-proofread-pending" }, { aiPending: true });
    return DecorationSet.create(doc, [highlight]);
  } catch {
    return DecorationSet.empty;
  }
}

// This route does not stream — the caller waits the full run with nothing to
// read — so the wait has to be legible or it reads as a hang. Measured
// throughput for the default 12B on Apple silicon is ~48 source chars/second,
// plus a couple of seconds of warm-up. A different model shifts this, so it is
// a hint, never a promise.
function etaSeconds(chars: number): number {
  return Math.max(5, Math.round((chars / 48 + 2) / 5) * 5);
}

let chipEl: HTMLElement | null = null;
let chipTicker: ReturnType<typeof setInterval> | undefined;
function showChip(view: EditorView, at: number, chars = 0) {
  hideChip();
  const el = document.createElement("div");
  el.className = "ai-proofread-chip";
  const spin = document.createElement("span");
  spin.className = "ai-proofread-spinner";
  const label = document.createTextNode("Checking…");
  el.append(spin, label);

  if (chars > 0) {
    const eta = etaSeconds(chars);
    const startedAt = Date.now();
    label.textContent = `Checking… ~${eta}s`;
    chipTicker = setInterval(() => {
      const elapsed = Math.round((Date.now() - startedAt) / 1000);
      label.textContent = `Checking… ${elapsed}s of ~${eta}s`;
    }, 1000);
  }
  try {
    const c = view.coordsAtPos(at);
    el.style.left = `${Math.min(c.left, window.innerWidth - 130)}px`;
    el.style.top = `${c.bottom + 8}px`;
  } catch {
    el.style.left = "50%";
    el.style.top = "80px";
  }
  document.body.appendChild(el);
  chipEl = el;
}
function hideChip() {
  if (chipTicker !== undefined) {
    clearInterval(chipTicker);
    chipTicker = undefined;
  }
  if (chipEl) {
    chipEl.remove();
    chipEl = null;
  }
}

/**
 * The share token for a publicly-viewed document, read off `/s/:token`. Members
 * viewing a document normally are on a different path and get `null` — they are
 * authorised by session instead.
 */
function shareTokenFromLocation(): string | null {
  const m = window.location.pathname.match(/^\/s\/([^/?#]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** Fetch (or cache) the LLM edit for a selection. Cache keyed by mode + exact text. */
async function getImproved(opts: ProofreadPluginOptions, selText: string): Promise<string> {
  const mode = opts.mode ?? "fix";
  const cacheKey = `${mode}\n${selText}`;
  const cached = proofreadCache.get(cacheKey);
  if (cached !== undefined) return cached;
  // Backstop for a dead connection: the server answers within its own timeout.
  const res = await fetch(`/api/proofread/${opts.docId}`, {
    method: "POST",
    signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: selText,
      language: opts.language,
      mode,
      shareToken: shareTokenFromLocation() || undefined,
    }),
  }).catch((err: unknown) => {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new Error("The AI server did not answer. Try again in a minute.");
    }
    throw err;
  });
  const data = (await res.json()) as { improved?: string; error?: string };
  if (!res.ok || data.error) throw new Error(data.error || `Request failed (${res.status})`);
  const improved = data.improved || selText;
  cacheSet(cacheKey, improved);
  return improved;
}

/** Read the current selection (or flash a hint and return null). */
function currentSelection(
  view: EditorView,
): { from: number; to: number; text: string } | null {
  const s = view.state.selection;
  if (s.empty || s.to - s.from < MIN_CHARS) {
    flash(view, "Select a sentence or two first");
    return null;
  }
  const { text } = selectionToText(view.state.doc, s.from, s.to);
  if (!text.trim()) return null;
  if (text.length > MAX_CHARS) {
    flash(
      view,
      `Selection is ${text.length.toLocaleString()} characters — check up to ` +
        `${MAX_CHARS.toLocaleString()} at a time (about a minute).`,
    );
    return null;
  }
  return { from: s.from, to: s.to, text };
}

/**
 * "Check" — minimal corrections rendered as inline underlines. Invoked from the
 * selection-menu item (`index.ts`). No-op if the selection is empty/short/busy.
 */
export async function runProofreadCheck(view: EditorView, opts: ProofreadPluginOptions): Promise<void> {
  if (busyViews.has(view)) return;
  const sel = currentSelection(view);
  if (!sel) return;
  busyViews.add(view);
  injectStyles();
  const passage = passageAt(view.state.doc, sel.text, sel.from);

  // Collapse the selection and mark the passage as "pending": a pulsing
  // highlight over the exact text + a spinner chip, both alive for the whole
  // request so the user sees this paragraph is being worked on.
  {
    const tr = view.state.tr.setMeta(proofreadPluginKey, pendingDecos(view.state.doc, sel.from, sel.to));
    try {
      tr.setSelection(TextSelection.create(tr.doc, Math.min(sel.to, tr.doc.content.size)));
    } catch { /* keep selection if collapsing fails */ }
    view.dispatch(tr);
    try {
      view.focus();
      window.getSelection()?.removeAllRanges();
    } catch { /* ignore */ }
  }
  showChip(view, sel.to, sel.text.length);

  const lang = detectLang(sel.text);
  statsSender?.track(opts.mode === "improve" ? "check_improve" : "check_fix", lang);

  try {
    const improved = await getImproved(opts, sel.text);
    publishStatus({ id: STATUS_ID, text: null }); // a good run clears an earlier error
    // The document may have changed while the model worked.
    const segs = locatePassage(view.state, passage);
    if (!segs) {
      view.dispatch(view.state.tr.setMeta(proofreadPluginKey, DecorationSet.empty));
      flash(view, CHANGED_MESSAGE);
      return;
    }
    const changes = diffToChanges(sel.text, improved);
    const decos = changesToDecorations(view.state.doc, segs, changes, lang);
    view.dispatch(view.state.tr.setMeta(proofreadPluginKey, decos)); // replaces the pulse
    if (changes.length === 0) {
      statsSender?.track("clean", lang);
      flash(view, "No issues found ✓");
    } else {
      statsSender?.track("suggested", lang, changes.length);
    }
  } catch (err) {
    statsSender?.track("error", lang);
    view.dispatch(view.state.tr.setMeta(proofreadPluginKey, DecorationSet.empty)); // clear the pulse
    const message = err instanceof Error ? err.message : "Check failed";
    // Prefer the footer; fall back to the floating notice when the host has none.
    const shown = publishStatus({
      id: STATUS_ID,
      text: shortMessage(message),
      title: message,
      tone: "error",
      ttlMs: ERROR_TTL_MS,
    });
    if (!shown) {
      flash(view, message);
    }
  } finally {
    hideChip();
    busyViews.delete(view);
  }
}

// ── plugin ───────────────────────────────────────────────────────────────────

export interface ProofreadPluginOptions {
  docId: string;
  language?: string;
  /** "fix" (default) corrects errors only; "improve" also tightens phrasing. */
  mode?: Mode;
}

/**
 * Remove suggestions whose text the transaction rewrote. `map` alone keeps a
 * decoration over text that replaced its range, so an accepted fix stayed
 * underlined. Touching an edit's edge doesn't count, only real overlap.
 *
 *   "aa [bad] cc"  --replace bad->good-->  "aa good cc"   underline gone
 *   "aa [bad] cc"  --replace "aa "------>  "xx [bad] cc"  underline kept
 */
function dropEdited(set: DecorationSet, tr: Transaction): DecorationSet {
  if (!tr.docChanged) {
    return set;
  }

  let result = set;
  tr.mapping.maps.forEach((map, i) => {
    const after = tr.mapping.slice(i + 1);
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const from = after.map(newStart, -1);
      const to = after.map(newEnd, 1);
      const edited = result.find(from, to).filter((d) => d.from < to && d.to > from);
      result = result.remove(edited);
    });
  });

  return result;
}

export function proofreadPlugin(opts: ProofreadPluginOptions): Plugin {
  return new Plugin<DecorationSet>({
    key: proofreadPluginKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr: Transaction, old: DecorationSet) {
        try {
          const meta = tr.getMeta(proofreadPluginKey) as DecorationSet | undefined;
          if (meta) return meta;
          return dropEdited(old.map(tr.mapping, tr.doc), tr);
        } catch {
          return DecorationSet.empty;
        }
      },
    },
    props: {
      decorations(state: EditorState) {
        return proofreadPluginKey.getState(state) ?? DecorationSet.empty;
      },
      handleClick(view: EditorView, pos: number, event: MouseEvent) {
        try {
          const set = proofreadPluginKey.getState(view.state);
          if (!set) return false;
          const hit = set.find(pos, pos)[0];
          if (!hit) return false;
          const spec = hit.spec as { aiEdit?: Edit };
          if (!spec.aiEdit) return false;
          const edit = spec.aiEdit;
          const onIgnore = () => {
            // The set at click time may be stale by now; drop from the live one.
            const live = proofreadPluginKey.getState(view.state);
            if (!live) {
              return;
            }
            const dismissed = live.find(undefined, undefined, (s) => s.aiEdit === edit);
            view.dispatch(view.state.tr.setMeta(proofreadPluginKey, live.remove(dismissed)));
          };
          // Read the range when Apply is pressed: the document may change while
          // the chip is open.
          openPopover(view, edit, () => liveRange(view.state, edit), onIgnore);
          return true;
        } catch {
          return false;
        }
      },
    },
    view() {
      // No UI of its own — the trigger lives in the selection menu
      // (`runProofreadCheck`). Counts outcomes, and tidies up any open popover /
      // chip on teardown.
      statsSender = shareTokenFromLocation() ? null : createStatsSender(opts.docId);
      return {
        destroy: () => {
          statsSender?.dispose();
          statsSender = null;
          closePopover();
          hideChip();
        },
      };
    },
  });
}
