"use client";

import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useErrorStore } from "@/stores/ErrorStore";

export const PELAGIC_GITHUB_URL = "https://github.com/layne1202/pelagic";

/** Unlock once user has used Pelagic on >= 3 distinct calendar days OR completed >= 3 exports. */
export const STAR_PROMPT_MIN_ACTIVE_DAYS = 3;
export const STAR_PROMPT_MIN_EXPORTS = 3;
/** Minimum cooldown between reminders after clicking "Later" / closing (30 days). */
export const STAR_PROMPT_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
/** Hard lifetime cap across all upgrades (even if user never stars). */
export const STAR_PROMPT_MAX_LIFETIME_PROMPTS = 3;
/** Gentle delay after a positive milestone (export / save / analysis) before showing modal. */
export const STAR_PROMPT_DELAY_MS = 1200;

const MAX_TRACKED_DAYS = 14;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface StarPromptState {
  activeDays: string[];
  exportCount: number;
  promptCount: number;
  lastPromptedAt: number | null;
  starred: boolean;
}

export type StarPromptMilestone = "export" | "project_save" | "analysis";

function defaultState(): StarPromptState {
  return {
    activeDays: [],
    exportCount: 0,
    promptCount: 0,
    lastPromptedAt: null,
    starred: false,
  };
}

let state: StarPromptState = defaultState();
let promptedThisSession = false;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let persistHook: (() => void) | null = null;

/** Format a local calendar day as YYYY-MM-DD. */
export function formatLocalDayKey(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function sanitizeStarPromptState(raw: unknown): StarPromptState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultState();
  }
  const obj = raw as Record<string, unknown>;
  const daySet = new Set<string>();
  if (Array.isArray(obj.activeDays)) {
    for (const item of obj.activeDays) {
      if (typeof item === "string" && DATE_RE.test(item)) {
        daySet.add(item);
      }
    }
  }
  const activeDays = Array.from(daySet).sort().slice(-MAX_TRACKED_DAYS);
  const exportCount =
    typeof obj.exportCount === "number" && Number.isFinite(obj.exportCount) && obj.exportCount >= 0
      ? Math.min(1_000_000, Math.floor(obj.exportCount))
      : 0;
  const promptCount =
    typeof obj.promptCount === "number" && Number.isFinite(obj.promptCount) && obj.promptCount >= 0
      ? Math.min(100, Math.floor(obj.promptCount))
      : 0;
  const lastPromptedAt =
    typeof obj.lastPromptedAt === "number" && Number.isFinite(obj.lastPromptedAt) && obj.lastPromptedAt > 0
      ? Math.floor(obj.lastPromptedAt)
      : null;
  const starred = obj.starred === true;

  return { activeDays, exportCount, promptCount, lastPromptedAt, starred };
}

/** Pure eligibility evaluator (exported for deterministic tests). */
export function canShowStarPrompt(
  current: StarPromptState,
  nowMs: number = Date.now(),
  alreadyPromptedThisSession: boolean = promptedThisSession
): boolean {
  if (current.starred) return false;
  if (alreadyPromptedThisSession) return false;
  if (current.promptCount >= STAR_PROMPT_MAX_LIFETIME_PROMPTS) return false;
  if (
    current.lastPromptedAt !== null &&
    nowMs - current.lastPromptedAt < STAR_PROMPT_COOLDOWN_MS
  ) {
    return false;
  }
  const unlocked =
    current.activeDays.length >= STAR_PROMPT_MIN_ACTIVE_DAYS ||
    current.exportCount >= STAR_PROMPT_MIN_EXPORTS;
  return unlocked;
}

/** Returns true if any other dialog, export recording, or error alert is currently visible. */
export function hasBlockingUIForStarPrompt(): boolean {
  const p = usePlotStore.getState();
  const a = useAnalysisStore.getState();
  const ex = useImageExportStore.getState();
  const err = useErrorStore.getState();

  if (
    p.showStarPromptModal ||
    p.showUpdateModal ||
    p.showAboutModal ||
    p.showDiskCacheModal ||
    p.showFeedbackModal ||
    p.showShortcutsModal ||
    p.showMetaModal ||
    p.showDiffModal ||
    p.showCommandPalette ||
    p.showArrayGrid ||
    p.showSplitCompare ||
    p.showPythonExportModal ||
    Boolean(p.discoveredStarId) ||
    Boolean(p.profileViewer?.active) ||
    Boolean(p.pendingMultiFiles && p.pendingMultiFiles.length > 0)
  ) {
    return true;
  }
  if (a.showAnalysisPanel) return true;
  const isExportingStatic = Boolean((ex as { isExportingStatic?: boolean }).isExportingStatic);
  if (ex.hideAxisControls || ex.isExportingVideo || isExportingStatic) return true;
  if (err.error) return true;
  return false;
}

/** Register persist callback from persistPrefs.ts (avoids circular module imports). */
export function registerStarPromptPersistHook(fn: () => void): void {
  persistHook = fn;
}

function triggerPersist() {
  try {
    persistHook?.();
  } catch {
    // ignore
  }
}

export function getStarPromptState(): StarPromptState {
  return {
    ...state,
    activeDays: [...state.activeDays],
  };
}

/**
 * Merge persisted state from `preferences.json` / `localStorage` with any events
 * captured earlier in the current boot sequence (monotonic merge so nothing is lost).
 */
export function hydrateStarPromptState(raw: unknown): StarPromptState {
  const loaded = sanitizeStarPromptState(raw);
  const mergedDays = Array.from(new Set([...loaded.activeDays, ...state.activeDays]))
    .sort()
    .slice(-MAX_TRACKED_DAYS);
  const lastPromptedAt =
    loaded.lastPromptedAt !== null && state.lastPromptedAt !== null
      ? Math.max(loaded.lastPromptedAt, state.lastPromptedAt)
      : (loaded.lastPromptedAt ?? state.lastPromptedAt);

  state = {
    activeDays: mergedDays,
    exportCount: Math.max(loaded.exportCount, state.exportCount),
    promptCount: Math.max(loaded.promptCount, state.promptCount),
    lastPromptedAt,
    starred: loaded.starred || state.starred,
  };
  return getStarPromptState();
}

/** Record today's local calendar day once per day. Returns true if a new day was added. */
export function recordActiveDay(now: Date = new Date()): boolean {
  const day = formatLocalDayKey(now);
  if (state.activeDays.includes(day)) return false;
  state = {
    ...state,
    activeDays: [...state.activeDays, day].sort().slice(-MAX_TRACKED_DAYS),
  };
  triggerPersist();
  return true;
}

export function cancelPendingStarPrompt(): void {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

/**
 * Notify that the user just completed a positive milestone (figure/data export, project save, or analysis).
 * - Always increments `exportCount` for `"export"` milestones and persists.
 * - Gently schedules the centered Star modal after 1.2s ONLY if all eligibility, cooldown, cap,
 *   and zero-collision UI guards pass.
 */
export function notifyStarPromptMilestone(
  kind: StarPromptMilestone,
  options?: { nowMs?: number; delayMs?: number }
): boolean {
  const nowMs = options?.nowMs ?? Date.now();
  const delayMs = options?.delayMs ?? STAR_PROMPT_DELAY_MS;

  if (kind === "export") {
    state = {
      ...state,
      exportCount: Math.min(1_000_000, state.exportCount + 1),
    };
    triggerPersist();
  }

  if (!canShowStarPrompt(state, nowMs, promptedThisSession)) return false;
  if (hasBlockingUIForStarPrompt()) return false;
  if (pendingTimer !== null) return false;

  const openIfStillEligible = () => {
    pendingTimer = null;
    const checkNow = options?.nowMs ?? Date.now();
    if (!canShowStarPrompt(state, checkNow, promptedThisSession)) return;
    if (hasBlockingUIForStarPrompt()) return;

    promptedThisSession = true;
    state = {
      ...state,
      promptCount: state.promptCount + 1,
      lastPromptedAt: checkNow,
    };
    triggerPersist();
    usePlotStore.getState().setShowStarPromptModal(true);
  };

  if (delayMs <= 0) {
    openIfStillEligible();
  } else {
    pendingTimer = setTimeout(openIfStillEligible, delayMs);
  }
  return true;
}

/** Mark that the user clicked "Star on GitHub" (modal, About dialog, or Help menu) -> silence forever. */
export function markUserStarred(): void {
  cancelPendingStarPrompt();
  const changed = !state.starred;
  if (changed) {
    state = {
      ...state,
      starred: true,
    };
  }
  if (usePlotStore.getState().showStarPromptModal) {
    usePlotStore.getState().setShowStarPromptModal(false);
  }
  if (changed) triggerPersist();
}

/** Close the Star prompt modal via "Later" / × / Esc / backdrop -> starts 30-day cooldown. */
export function dismissStarPromptLater(nowMs: number = Date.now()): void {
  cancelPendingStarPrompt();
  if (usePlotStore.getState().showStarPromptModal) {
    usePlotStore.getState().setShowStarPromptModal(false);
  }
  state = {
    ...state,
    lastPromptedAt: Math.max(state.lastPromptedAt ?? 0, Math.floor(nowMs)),
  };
  triggerPersist();
}

/** Test-only helper to reset in-memory runtime state cleanly between unit tests. */
export function _resetStarPromptRuntimeForTests(): void {
  cancelPendingStarPrompt();
  state = defaultState();
  promptedThisSession = false;
}
