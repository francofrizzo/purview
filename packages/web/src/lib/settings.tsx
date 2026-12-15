/**
 * Central preferences store.
 *
 * One typed object under one localStorage key, exposed through context. Parsing
 * is migration-tolerant: unknown keys are dropped, missing/invalid ones fall
 * back to their default, and nothing here ever throws — a corrupt value must
 * never keep the app from rendering. Standalone preferences that predate this
 * store (`reviewer.diffViewMode`, `reviewer.diffWrap`) are folded in on first
 * load so an existing user keeps their choices.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  DEFAULT_THEME_ID,
  resolveTheme,
  tokensFor,
  type ChromeTokens,
  type ThemeDef,
} from "./themes";

export type DiffViewMode = "unified" | "split";
export type ChatMode = "dock" | "float";
export interface ChatFloatRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const UNIT_DETAILS = ["heart", "files", "findings"] as const;
export const LINE_COUNTS = ["implementation", "authored", "all"] as const;
/** What the PR header's size counts: the implementation, everything but generated files, or every line. */
export type LineCounts = (typeof LINE_COUNTS)[number];
export type UnitDetail = (typeof UNIT_DETAILS)[number];

export interface Settings {
  /** Theme id, or "system" to follow prefers-color-scheme (the default). */
  themeId: string;
  /** Font family name for code/diff areas. Empty = the built-in mono stack. */
  codeFont: string;
  /** Use the code font for the UI chrome too. */
  useCodeFontForUi: boolean;
  /** Code font size in px (clamped to 11–16). */
  codeFontSize: number;
  /** Tab width in the diff. */
  tabSize: 2 | 4 | 8;
  diffViewMode: DiffViewMode;
  diffWrap: boolean;
  /** Marking a hunk viewed folds it shut (and un-viewing unfolds it). */
  autoCollapseViewedHunks: boolean;
  /** Hunks the analysis marks skippable open folded shut. */
  foldSkippableHunks: boolean;
  /** Hovering a diff line shows who last changed it, from the local clone; `B` flips it. */
  diffBlame: boolean;
  /** The PR's own description opens the overview, before Purview's sections, instead of after them. */
  descriptionFirst: boolean;
  /** Where it lands shows each file's and folder's lines added and removed. */
  landsLineCounts: boolean;
  /** What "copy all for agent" does: copy, or copy and archive what it copied. The last one used. */
  copyBundleMode: "copy" | "archive";
  /** Moved-code blocks open folded behind their band. */
  foldMovedBlocks: boolean;
  /** Drop fully-viewed units out of the sidebar (except the selected one). */
  hideReviewedUnits: boolean;
  /** How the sidebar's review progress bar is split: by attention or by unit kind. */
  progressSplit: "attention" | "kind";
  /** The comment box's formatting row is open; `Aa` flips it and it stays. */
  composerFormatting: boolean;
  /** The PR view's panes sit edge to edge instead of as cards on a desk. */
  flatWorkspace: boolean;
  /** Which list under the open unit's line of counts is open; it stays open from unit to unit. */
  unitDetail: UnitDetail | null;
  /** which lines the PR header counts */
  lineCounts: LineCounts;
  /** Line counts leave generated files out: the PR list, the units, the header's starting point. */
  omitGeneratedLines: boolean;
  /** Width of the review chat panel in px (clamped to the range below). */
  chatPanelWidth: number;
  /** The chat as a tab of the right dock, or a window floating over the page. */
  chatMode: ChatMode;
  /** Where the floating chat sits and how big it is; null until first moved
   *  (it opens in the bottom-right corner). Kept inside the window on use. */
  chatFloat: ChatFloatRect | null;
  /** Column-mode sidebar collapsed to nothing. Ignored in drawer mode, where
   *  the sidebar always starts closed regardless of this. */
  sidebarCollapsed: boolean;
  /** Width of the sidebar column in px (clamped to the range below). */
  sidebarColumnWidth: number;
  /** Days after which "asked you Nd ago" turns yellow, orange and red. */
  requestAgeDays: RequestAgeDays;
  /** GitHub review threads: resolved ones show collapsed (on) or not at all (off). */
  showResolvedThreads: boolean;
  /** GitHub review threads AI reviewers started (CodeRabbit, Copilot…). */
  showAiReviewers: boolean;
  /** AI reviewers hidden one by one, by bot key (lib/threads.ts `botKey`). */
  hiddenBots: string[];
  /** The home list shows one line per PR. */
  compactRows: boolean;
  /** The home list's folded tag groups, as `repo|block|tag` (lib/prList.ts `tagFoldKey`). */
  foldedTagGroups: string[];
  /** The home list's folded blocks (waiting on your review, your PRs, other PRs), as `repo|block`. */
  foldedPrBlocks: string[];
}

export type RequestAgeDays = [number, number, number];
export const MAX_REQUEST_AGE_DAYS = 90;

export const SETTINGS_KEY = "reviewer.settings";
export const LEGACY_VIEW_MODE_KEY = "reviewer.diffViewMode";
export const LEGACY_WRAP_KEY = "reviewer.diffWrap";

export const CODE_FONT_FALLBACK =
  'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
// "IBM Plex Sans Variable" is bundled (see main.tsx); the plain name catches a
// locally installed Plex during the flash before the bundled face loads.
export const UI_FONT_FALLBACK =
  '"IBM Plex Sans Variable", "IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';

export const MIN_CHAT_PANEL_WIDTH = 320;
export const MAX_CHAT_PANEL_WIDTH = 760;
export const DEFAULT_CHAT_PANEL_WIDTH = 420;

export const MIN_SIDEBAR_WIDTH = 260;
export const MAX_SIDEBAR_WIDTH = 560;
export const DEFAULT_SIDEBAR_WIDTH = 352;

export const MIN_CODE_FONT_SIZE = 11;
export const MAX_CODE_FONT_SIZE = 16;
export const TAB_SIZES = [2, 4, 8] as const;

export const DEFAULT_SETTINGS: Settings = {
  themeId: DEFAULT_THEME_ID,
  codeFont: "",
  useCodeFontForUi: false,
  codeFontSize: 12,
  tabSize: 8,
  diffViewMode: "unified",
  diffWrap: true,
  autoCollapseViewedHunks: true,
  foldSkippableHunks: false,
  diffBlame: false,
  copyBundleMode: "copy",
  descriptionFirst: false,
  landsLineCounts: false,
  foldMovedBlocks: false,
  hideReviewedUnits: false,
  progressSplit: "attention",
  composerFormatting: false,
  flatWorkspace: false,
  unitDetail: null,
  lineCounts: "implementation",
  omitGeneratedLines: false,
  chatPanelWidth: DEFAULT_CHAT_PANEL_WIDTH,
  chatMode: "dock",
  chatFloat: null,
  sidebarCollapsed: false,
  sidebarColumnWidth: DEFAULT_SIDEBAR_WIDTH,
  requestAgeDays: [1, 3, 7],
  showResolvedThreads: true,
  showAiReviewers: true,
  hiddenBots: [],
  compactRows: false,
  foldedTagGroups: [],
  foldedPrBlocks: [],
};

export function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Coerce arbitrary parsed JSON into a complete Settings object.
 * `legacy` supplies values for keys the stored object doesn't have yet.
 */
export function parseSettings(raw: unknown, legacy: Partial<Settings> = {}): Settings {
  const base: Settings = { ...DEFAULT_SETTINGS, ...pickValid(legacy) };
  if (!isRecord(raw)) return base;
  return { ...base, ...pickValid(raw) };
}

/** Keep only keys we know, with values of the right shape. */
function pickValid(raw: Record<string, unknown> | Partial<Settings>): Partial<Settings> {
  const out: Partial<Settings> = {};
  const r = raw as Record<string, unknown>;

  if (typeof r.themeId === "string" && r.themeId.trim()) out.themeId = r.themeId.trim();
  if (typeof r.codeFont === "string") out.codeFont = r.codeFont.trim();
  if (typeof r.useCodeFontForUi === "boolean") out.useCodeFontForUi = r.useCodeFontForUi;
  if (typeof r.codeFontSize === "number" && Number.isFinite(r.codeFontSize)) {
    out.codeFontSize = Math.min(
      MAX_CODE_FONT_SIZE,
      Math.max(MIN_CODE_FONT_SIZE, Math.round(r.codeFontSize)),
    );
  }
  if (r.tabSize === 2 || r.tabSize === 4 || r.tabSize === 8) out.tabSize = r.tabSize;
  if (r.diffViewMode === "unified" || r.diffViewMode === "split") out.diffViewMode = r.diffViewMode;
  if (typeof r.diffWrap === "boolean") out.diffWrap = r.diffWrap;
  if (typeof r.autoCollapseViewedHunks === "boolean") {
    out.autoCollapseViewedHunks = r.autoCollapseViewedHunks;
  }
  if (typeof r.foldSkippableHunks === "boolean") out.foldSkippableHunks = r.foldSkippableHunks;
  if (typeof r.diffBlame === "boolean") out.diffBlame = r.diffBlame;
  if (typeof r.descriptionFirst === "boolean") out.descriptionFirst = r.descriptionFirst;
  if (typeof r.landsLineCounts === "boolean") out.landsLineCounts = r.landsLineCounts;
  if (r.copyBundleMode === "copy" || r.copyBundleMode === "archive") out.copyBundleMode = r.copyBundleMode;
  if (typeof r.foldMovedBlocks === "boolean") out.foldMovedBlocks = r.foldMovedBlocks;
  if (typeof r.hideReviewedUnits === "boolean") out.hideReviewedUnits = r.hideReviewedUnits;
  if (r.progressSplit === "attention" || r.progressSplit === "kind") out.progressSplit = r.progressSplit;
  if (typeof r.chatPanelWidth === "number" && Number.isFinite(r.chatPanelWidth)) {
    out.chatPanelWidth = clampChatPanelWidth(r.chatPanelWidth);
  }
  if (r.chatMode === "dock" || r.chatMode === "float") out.chatMode = r.chatMode;
  if (r.chatFloat === null) out.chatFloat = null;
  else if (isRecord(r.chatFloat)) {
    const { x, y, w, h } = r.chatFloat;
    const nums = [x, y, w, h];
    if (nums.every((n) => typeof n === "number" && Number.isFinite(n))) {
      out.chatFloat = { x: Math.round(x as number), y: Math.round(y as number), w: Math.round(w as number), h: Math.round(h as number) };
    }
  }
  if (typeof r.sidebarCollapsed === "boolean") out.sidebarCollapsed = r.sidebarCollapsed;
  if (typeof r.unitDetail === "string" && (UNIT_DETAILS as readonly string[]).includes(r.unitDetail)) {
    out.unitDetail = r.unitDetail as UnitDetail;
  } else if (r.unitDetail === null) out.unitDetail = null;
  else if (r.unitFilesOpen === true) out.unitDetail = "files";
  if (typeof r.lineCounts === "string" && (LINE_COUNTS as readonly string[]).includes(r.lineCounts)) {
    out.lineCounts = r.lineCounts as LineCounts;
  } else if (r.allLineCounts === true) out.lineCounts = "all";
  if (typeof r.omitGeneratedLines === "boolean") out.omitGeneratedLines = r.omitGeneratedLines;
  if (typeof r.composerFormatting === "boolean") out.composerFormatting = r.composerFormatting;
  if (typeof r.flatWorkspace === "boolean") out.flatWorkspace = r.flatWorkspace;
  if (typeof r.sidebarColumnWidth === "number" && Number.isFinite(r.sidebarColumnWidth)) {
    out.sidebarColumnWidth = clampSidebarWidth(r.sidebarColumnWidth);
  }
  if (
    Array.isArray(r.requestAgeDays) &&
    r.requestAgeDays.length === 3 &&
    r.requestAgeDays.every((d) => typeof d === "number" && Number.isFinite(d))
  ) {
    out.requestAgeDays = r.requestAgeDays.map((d: number) =>
      Math.min(MAX_REQUEST_AGE_DAYS, Math.max(0, Math.round(d))),
    ) as RequestAgeDays;
  }
  if (typeof r.showResolvedThreads === "boolean") out.showResolvedThreads = r.showResolvedThreads;
  if (typeof r.showAiReviewers === "boolean") out.showAiReviewers = r.showAiReviewers;
  if (Array.isArray(r.hiddenBots)) {
    out.hiddenBots = [
      ...new Set(
        r.hiddenBots.filter((b): b is string => typeof b === "string" && b.trim() !== "").map((b) => b.trim().toLowerCase()),
      ),
    ];
  }
  if (typeof r.compactRows === "boolean") out.compactRows = r.compactRows;
  if (Array.isArray(r.foldedTagGroups)) {
    out.foldedTagGroups = [...new Set(r.foldedTagGroups.filter((k): k is string => typeof k === "string" && k !== ""))];
  }
  if (Array.isArray(r.foldedPrBlocks)) {
    out.foldedPrBlocks = [...new Set(r.foldedPrBlocks.filter((k): k is string => typeof k === "string" && k !== ""))];
  }
  return out;
}

/** Values carried over from the pre-store standalone keys. */
export function readLegacySettings(storage: Pick<Storage, "getItem"> | null): Partial<Settings> {
  if (!storage) return {};
  const out: Partial<Settings> = {};
  try {
    const mode = storage.getItem(LEGACY_VIEW_MODE_KEY);
    if (mode === "split" || mode === "unified") out.diffViewMode = mode;
    const wrap = storage.getItem(LEGACY_WRAP_KEY);
    if (wrap === "off") out.diffWrap = false;
    else if (wrap === "on") out.diffWrap = true;
  } catch {
    /* storage disabled — defaults are fine */
  }
  return out;
}

export function loadSettings(): Settings {
  if (typeof localStorage === "undefined") return { ...DEFAULT_SETTINGS };
  const legacy = readLegacySettings(localStorage);
  let raw: unknown = null;
  try {
    const text = localStorage.getItem(SETTINGS_KEY);
    if (text) raw = JSON.parse(text);
  } catch {
    /* unreadable or malformed — fall through to defaults */
  }
  return parseSettings(raw, legacy);
}

function saveSettings(settings: Settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    // Keep the legacy keys aligned so an older tab (or a rollback) still sees
    // the current choice rather than silently reverting to defaults.
    localStorage.setItem(LEGACY_VIEW_MODE_KEY, settings.diffViewMode);
    localStorage.setItem(LEGACY_WRAP_KEY, settings.diffWrap ? "on" : "off");
  } catch {
    /* private mode / storage disabled — keep the in-memory preference */
  }
}

/** CSS generic families must stay unquoted to keep their meaning. */
const GENERIC_FAMILIES = new Set([
  "monospace",
  "sans-serif",
  "serif",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-monospace",
  "ui-sans-serif",
  "ui-serif",
  "ui-rounded",
]);

/** Quote a family name (unless generic), then append the fallback chain. */
export function fontStack(family: string, fallback: string): string {
  // Quotes/backslashes/semicolons would let a family name escape the declaration.
  const name = family.replace(/["\\;]/g, "").trim();
  if (!name) return fallback;
  if (GENERIC_FAMILIES.has(name.toLowerCase())) return `${name}, ${fallback}`;
  return `"${name}", ${fallback}`;
}

export function clampChatPanelWidth(width: number): number {
  return Math.min(MAX_CHAT_PANEL_WIDTH, Math.max(MIN_CHAT_PANEL_WIDTH, Math.round(width)));
}

export function lineHeightFor(fontSize: number): number {
  return Math.round(fontSize * 1.66);
}

export interface ResolvedAppearance {
  theme: ThemeDef;
  tokens: ChromeTokens;
  codeFont: string;
  uiFont: string;
  codeFontSize: number;
  codeLineHeight: number;
  tabSize: number;
}

export function resolveAppearance(settings: Settings, prefersLight: boolean): ResolvedAppearance {
  const theme = resolveTheme(settings.themeId, prefersLight);
  const codeFont = fontStack(settings.codeFont, CODE_FONT_FALLBACK);
  return {
    theme,
    tokens: tokensFor(theme),
    codeFont,
    uiFont: settings.useCodeFontForUi ? codeFont : UI_FONT_FALLBACK,
    codeFontSize: settings.codeFontSize,
    codeLineHeight: lineHeightFor(settings.codeFontSize),
    tabSize: settings.tabSize,
  };
}

/** Push the resolved appearance onto the document as inline custom properties. */
export function applyAppearance(a: ResolvedAppearance) {
  if (typeof document === "undefined") return;
  const root = document.documentElement.style;
  for (const [name, value] of Object.entries(a.tokens)) root.setProperty(`--${name}`, value);
  root.setProperty("--font-code", a.codeFont);
  root.setProperty("--font-ui", a.uiFont);
  root.setProperty("--code-font-size", `${a.codeFontSize}px`);
  root.setProperty("--code-line-height", `${a.codeLineHeight}px`);
  root.setProperty("--tab-size", String(a.tabSize));
  root.setProperty("color-scheme", a.theme.mode);
  document.documentElement.dataset.theme = a.theme.id;
  // For CSS that swaps whole assets by lightness (the logo), not just colors.
  document.documentElement.dataset.mode = a.theme.mode;
}

const prefersLightQuery = "(prefers-color-scheme: light)";

function readPrefersLight(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(prefersLightQuery).matches
    : false;
}

/** Apply the stored appearance before React mounts, avoiding a flash. */
export function bootstrapAppearance() {
  applyAppearance(resolveAppearance(loadSettings(), readPrefersLight()));
}

interface SettingsContextValue {
  settings: Settings;
  appearance: ResolvedAppearance;
  update: (patch: Partial<Settings>) => void;
  reset: () => void;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [prefersLight, setPrefersLight] = useState(readPrefersLight);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(prefersLightQuery);
    const onChange = () => setPrefersLight(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  // Cross-tab sync: another tab's write becomes this tab's state.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key && e.key !== SETTINGS_KEY) return;
      setSettings(loadSettings());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((cur) => {
      const next = parseSettings({ ...cur, ...patch });
      saveSettings(next);
      return next;
    });
  }, []);

  const reset = useCallback(() => {
    const next = { ...DEFAULT_SETTINGS };
    saveSettings(next);
    setSettings(next);
  }, []);

  const appearance = useMemo(
    () => resolveAppearance(settings, prefersLight),
    [settings, prefersLight],
  );

  useLayoutEffect(() => {
    applyAppearance(appearance);
  }, [appearance]);

  const value = useMemo(
    () => ({ settings, appearance, update, reset }),
    [settings, appearance, update, reset],
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error("useSettings must be used inside <SettingsProvider>");
  return ctx;
}

/** The review-thread filters, in the shape lib/threads.ts takes, plus setters. */
export function useThreadFilters() {
  const { settings, update } = useSettings();
  const filters = useMemo(
    () => ({
      showResolved: settings.showResolvedThreads,
      showAiReviewers: settings.showAiReviewers,
      hiddenBots: settings.hiddenBots,
    }),
    [settings.showResolvedThreads, settings.showAiReviewers, settings.hiddenBots],
  );
  return {
    filters,
    setShowResolved: (v: boolean) => update({ showResolvedThreads: v }),
    setShowAiReviewers: (v: boolean) => update({ showAiReviewers: v }),
    setBotHidden: (key: string, hidden: boolean) =>
      update({
        hiddenBots: hidden
          ? [...new Set([...settings.hiddenBots, key])]
          : settings.hiddenBots.filter((b) => b !== key),
      }),
  };
}

/** Convenience for the diff surface, which only cares about these two. */
export function useDiffViewPrefs() {
  const { settings, update } = useSettings();
  return {
    viewMode: settings.diffViewMode,
    wrap: settings.diffWrap,
    setViewMode: (mode: DiffViewMode) => update({ diffViewMode: mode }),
    setWrap: (wrap: boolean) => update({ diffWrap: wrap }),
    toggleViewMode: () =>
      update({ diffViewMode: settings.diffViewMode === "unified" ? "split" : "unified" }),
    toggleWrap: () => update({ diffWrap: !settings.diffWrap }),
  };
}
