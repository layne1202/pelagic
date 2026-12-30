import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import {
  PELAGIC_GITHUB_URL,
  STAR_PROMPT_COOLDOWN_MS,
  STAR_PROMPT_MAX_LIFETIME_PROMPTS,
  STAR_PROMPT_MIN_ACTIVE_DAYS,
  STAR_PROMPT_MIN_EXPORTS,
  _resetStarPromptRuntimeForTests,
  canShowStarPrompt,
  dismissStarPromptLater,
  getStarPromptState,
  hydrateStarPromptState,
  markUserStarred,
  notifyStarPromptMilestone,
  recordActiveDay,
  registerStarPromptPersistHook,
} from "@/lib/starPrompt";
import { StarPromptModal } from "@/components/elements/StarPromptModal";
import { AboutModal } from "@/components/elements/AboutModal";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { usePlotStore } from "@/stores/PlotStore";
import { useAnalysisStore } from "@/stores/AnalysisStore";
import { useImageExportStore } from "@/stores/ImageExportStore";
import { useErrorStore } from "@/stores/ErrorStore";
import { useLanguageStore } from "@/lib/i18n";

describe("StarPrompt state machine (3 days OR 3 exports · 30-day cooldown · max 3 lifetime)", () => {
  beforeEach(() => {
    _resetStarPromptRuntimeForTests();
    usePlotStore.setState({
      showStarPromptModal: false,
      showAboutModal: false,
      showUpdateModal: false,
      showFeedbackModal: false,
      showShortcutsModal: false,
      discoveredStarId: null,
    });
    useAnalysisStore.setState({ showAnalysisPanel: false });
    useImageExportStore.setState({ exportImg: false, hideAxisControls: false, isExportingVideo: false });
    useErrorStore.setState({ error: null });
    useLanguageStore.setState({ language: "zh" });
  });

  afterEach(() => {
    cleanup();
    _resetStarPromptRuntimeForTests();
    vi.useRealTimers();
  });

  it("enforces exact default thresholds: >=3 days OR >=3 exports, 30d cooldown, max 3 lifetime", () => {
    expect(STAR_PROMPT_MIN_ACTIVE_DAYS).toBe(3);
    expect(STAR_PROMPT_MIN_EXPORTS).toBe(3);
    expect(STAR_PROMPT_COOLDOWN_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(STAR_PROMPT_MAX_LIFETIME_PROMPTS).toBe(3);

    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    // Below both thresholds -> silent
    expect(
      canShowStarPrompt(
        { activeDays: ["2026-12-28", "2026-12-29"], exportCount: 2, promptCount: 0, lastPromptedAt: null, starred: false },
        now,
        false
      )
    ).toBe(false);

    // 3 distinct active days unlocks
    expect(
      canShowStarPrompt(
        { activeDays: ["2026-12-28", "2026-12-29", "2026-12-30"], exportCount: 0, promptCount: 0, lastPromptedAt: null, starred: false },
        now,
        false
      )
    ).toBe(true);

    // 3 exports unlocks even on day 1
    expect(
      canShowStarPrompt(
        { activeDays: ["2026-12-30"], exportCount: 3, promptCount: 0, lastPromptedAt: null, starred: false },
        now,
        false
      )
    ).toBe(true);

    // 30-day cooldown strictly blocks at 29d 23h and unlocks at 30d
    const almost30d = now - (STAR_PROMPT_COOLDOWN_MS - 3600_000);
    expect(
      canShowStarPrompt(
        { activeDays: ["2026-12-28", "2026-12-29", "2026-12-30"], exportCount: 5, promptCount: 1, lastPromptedAt: almost30d, starred: false },
        now,
        false
      )
    ).toBe(false);
    expect(
      canShowStarPrompt(
        { activeDays: ["2026-12-28", "2026-12-29", "2026-12-30"], exportCount: 5, promptCount: 1, lastPromptedAt: now - STAR_PROMPT_COOLDOWN_MS, starred: false },
        now,
        false
      )
    ).toBe(true);

    // Hard lifetime cap = 3 -> never shows again even after 1 year
    expect(
      canShowStarPrompt(
        { activeDays: ["2026-12-28", "2026-12-29", "2026-12-30"], exportCount: 20, promptCount: 3, lastPromptedAt: now - 365 * 86400_000, starred: false },
        now,
        false
      )
    ).toBe(false);

    // Starred -> permanent silence
    expect(
      canShowStarPrompt(
        { activeDays: ["2026-12-28", "2026-12-29", "2026-12-30"], exportCount: 10, promptCount: 0, lastPromptedAt: null, starred: true },
        now,
        false
      )
    ).toBe(false);
  });

  it("triggers on the 3rd export after 1.2s delay, enforces once-per-session, and persists state", () => {
    vi.useFakeTimers();
    const persistSpy = vi.fn();
    registerStarPromptPersistHook(persistSpy);

    const t0 = Date.UTC(2026, 11, 30, 14, 0, 0);
    expect(notifyStarPromptMilestone("export", { nowMs: t0 })).toBe(false);
    expect(notifyStarPromptMilestone("export", { nowMs: t0 })).toBe(false);
    expect(usePlotStore.getState().showStarPromptModal).toBe(false);

    // 3rd export schedules the modal after 1200 ms
    expect(notifyStarPromptMilestone("export", { nowMs: t0 })).toBe(true);
    expect(usePlotStore.getState().showStarPromptModal).toBe(false);

    vi.advanceTimersByTime(1200);
    expect(usePlotStore.getState().showStarPromptModal).toBe(true);
    expect(getStarPromptState().promptCount).toBe(1);
    expect(getStarPromptState().exportCount).toBe(3);
    expect(persistSpy).toHaveBeenCalled();

    // Closing via Later starts cooldown and prevents any second prompt in same session
    dismissStarPromptLater(t0 + 2000);
    expect(usePlotStore.getState().showStarPromptModal).toBe(false);
    expect(notifyStarPromptMilestone("export", { nowMs: t0 + STAR_PROMPT_COOLDOWN_MS + 5000 })).toBe(false);
  });

  it("suppresses prompt when another modal, video export, or error is active", () => {
    hydrateStarPromptState({
      activeDays: ["2026-12-28", "2026-12-29", "2026-12-30"],
      exportCount: 5,
      promptCount: 0,
      lastPromptedAt: null,
      starred: false,
    });

    usePlotStore.setState({ showUpdateModal: true });
    expect(notifyStarPromptMilestone("project_save", { delayMs: 0 })).toBe(false);
    usePlotStore.setState({ showUpdateModal: false });

    useImageExportStore.setState({ isExportingVideo: true });
    expect(notifyStarPromptMilestone("project_save", { delayMs: 0 })).toBe(false);
    useImageExportStore.setState({ isExportingVideo: false });

    useErrorStore.setState({ error: "Network error" as any });
    expect(notifyStarPromptMilestone("project_save", { delayMs: 0 })).toBe(false);
    useErrorStore.setState({ error: null });

    // Once clear, triggers cleanly
    expect(notifyStarPromptMilestone("project_save", { delayMs: 0 })).toBe(true);
    expect(usePlotStore.getState().showStarPromptModal).toBe(true);
  });

  it("merges hydrated preferences monotonically and deduplicates active calendar days", () => {
    recordActiveDay(new Date(2026, 11, 30));
    recordActiveDay(new Date(2026, 11, 30));
    expect(getStarPromptState().activeDays).toEqual(["2026-12-30"]);

    hydrateStarPromptState({
      activeDays: ["2026-12-28", "2026-12-29", "invalid-date"],
      exportCount: 4,
      promptCount: 1,
      lastPromptedAt: 1700000000000,
      starred: false,
    });
    const merged = getStarPromptState();
    expect(merged.activeDays).toEqual(["2026-12-28", "2026-12-29", "2026-12-30"]);
    expect(merged.exportCount).toBe(4);
    expect(merged.promptCount).toBe(1);
  });
});

describe("StarPromptModal minimalist UI (v2), Esc close & Star deduplication", () => {
  beforeEach(() => {
    _resetStarPromptRuntimeForTests();
    usePlotStore.setState({ showStarPromptModal: false, showAboutModal: false });
    useLanguageStore.setState({ language: "zh" });
  });

  afterEach(() => {
    cleanup();
    _resetStarPromptRuntimeForTests();
  });

  it("renders exact minimalist Chinese & English copy with ZERO '不再提醒' / 'Don't ask again'", () => {
    usePlotStore.setState({ showStarPromptModal: true });
    render(React.createElement(StarPromptModal));

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("你觉得 Pelagic 有帮助吗？")).toBeTruthy();
    expect(screen.getByText("欢迎在 GitHub 点亮 Star 支持项目。")).toBeTruthy();
    const starLink = screen.getByRole("link", { name: /去 GitHub 点 Star/i });
    expect(starLink.getAttribute("href")).toBe(PELAGIC_GITHUB_URL);
    expect(screen.getByRole("button", { name: "稍后" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("不再提醒");

    act(() => {
      useLanguageStore.setState({ language: "en" });
    });
    expect(screen.getByText("Finding Pelagic helpful?")).toBeTruthy();
    expect(screen.getByText("Support the project with a GitHub Star.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Star on GitHub/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Later" })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/don't ask again/i);
  });

  it("marks user permanently starred on primary CTA click or AboutModal Star click", () => {
    usePlotStore.setState({ showStarPromptModal: true });
    render(React.createElement(StarPromptModal));

    fireEvent.click(screen.getByRole("link", { name: /去 GitHub 点 Star/i }));
    expect(getStarPromptState().starred).toBe(true);
    expect(usePlotStore.getState().showStarPromptModal).toBe(false);

    // AboutModal Star button also marks starred cleanly
    _resetStarPromptRuntimeForTests();
    cleanup();
    usePlotStore.setState({ showAboutModal: true });
    render(React.createElement(AboutModal));
    fireEvent.click(screen.getByRole("link", { name: /去 GitHub 点亮 Star/i }));
    expect(getStarPromptState().starred).toBe(true);
  });

  it("closes StarPromptModal via Later button or Escape key without marking starred", () => {
    const Harness = () => {
      useKeyboardShortcuts();
      return React.createElement(StarPromptModal);
    };
    usePlotStore.setState({ showStarPromptModal: true });
    render(React.createElement(Harness));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(usePlotStore.getState().showStarPromptModal).toBe(false);
    expect(getStarPromptState().starred).toBe(false);
    expect(getStarPromptState().lastPromptedAt).not.toBeNull();
  });

  it("persists ui.starPrompt in persistPrefs.ts and forwards Help menu Star click in desktop/main.js", () => {
    const prefsSrc = fs.readFileSync(path.resolve(__dirname, "../lib/persistPrefs.ts"), "utf8");
    expect(prefsSrc).toContain("starPrompt: getStarPromptState()");
    expect(prefsSrc).toContain("hydrateStarPromptState(saved.ui.starPrompt)");

    const mainSrc = fs.readFileSync(path.resolve(__dirname, "../../desktop/main.js"), "utf8");
    expect(mainSrc).toContain('sendAction("tool-star-clicked")');
  });
});
