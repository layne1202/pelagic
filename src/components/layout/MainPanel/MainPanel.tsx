"use client";

import React from 'react'
import '../css/MainPanel.css'
import { PlotType, Variables, Colormaps, AdjustPlot, Dataset } from '@/components/ui'
import { Card } from "@/components/ui/card"
import { usePanelSide } from './PanelButton'
import { useLanguageStore } from '@/lib/i18n'

const MainPanel = () => {
  const popoverSide = usePanelSide();
  const zh = useLanguageStore((s) => s.language === 'zh');
  const isHorizontal = popoverSide === 'top';

  return (
    <Card
      className="panel-container"
      role="toolbar"
      aria-label={zh ? '主控制栏' : 'Main controls'}
    >
      {/* Data group: Dataset & Variables */}
      <Dataset />
      <Variables />

      {/* Subtle visual grouping divider between Data and View & Style */}
      <div
        role="separator"
        aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
        className={
          isHorizontal
            ? 'h-6 w-px bg-border/75 shrink-0 mx-0.5'
            : 'w-6 h-px bg-border/75 shrink-0 my-0.5'
        }
      />

      {/* View & Style group: PlotType, Colormaps, AdjustPlot */}
      <PlotType />
      <Colormaps />
      <AdjustPlot />
    </Card>
  )
}

export default MainPanel
