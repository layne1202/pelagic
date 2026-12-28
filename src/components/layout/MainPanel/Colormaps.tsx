"use client";

import React, { useMemo } from 'react'
import { getColormapGradientCss } from '@/gpu/textures';
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Button } from "@/components/ui/button-enhanced";
import { QuickTip } from '@/components/widgets/QuickTip';
import { useGlobalStore } from '@/stores/GlobalStore';
import { useColormapStore } from '@/stores/ColormapStore';
import { useShallow } from 'zustand/shallow';
import UnivariateColor from '@/components/elements/UnivariateColor';
import { BivariateColormap, getBivariateCss } from '@/components/elements/BivariateColor';
import { usePanelSide } from './PanelButton';
import { useT } from '@/lib/i18n';

const Colormaps = () => {
  const { t } = useT();
  const zh = t.plot === '绘图';
  const { colormapName, flipColormap, bottomLeft, bottomRight, topLeft, mixMode, resolution } = useColormapStore(
    useShallow((s) => ({
      colormapName: s.colormapName,
      flipColormap: s.flipColormap,
      bottomLeft: s.bottomLeft,
      bottomRight: s.bottomRight,
      topLeft: s.topLeft,
      mixMode: s.mixMode,
      resolution: s.resolution,
    }))
  );
  const bivariate = useGlobalStore(s => s.bivariate);
  const popoverSide = usePanelSide();
  const resolvedName = (colormapName === 'Default' ? 'Spectral' : colormapName) || 'Spectral';

  const colormapBG = useMemo(
    () =>
      bivariate
        ? getBivariateCss(bottomLeft, bottomRight, topLeft, mixMode, resolution)
        : getColormapGradientCss(resolvedName),
    [bottomLeft, bottomRight, topLeft, mixMode, resolvedName, bivariate, resolution]
  );

  return (
    <div className="relative">
      <Popover>
        <PopoverTrigger asChild>
          <div>
            <QuickTip message={t.changeColormap} side={popoverSide}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t.changeColormap}
                className="size-10 cursor-pointer hover:scale-90 transition-transform duration-100 ease-out rounded-xl flex items-center justify-center"
              >
                <span
                  aria-hidden="true"
                  className="size-7 rounded-full ring-1 ring-border/80 shadow-sm block cmap-trigger"
                  style={{
                    backgroundImage: colormapBG,
                    backgroundRepeat: 'no-repeat',
                    backgroundPosition: 'center',
                    backgroundSize: '100% 100%',
                    imageRendering: "pixelated",
                    transform: flipColormap && !bivariate ? "scaleX(-1)" : undefined,
                  }}
                />
              </Button>
            </QuickTip>
          </div>
        </PopoverTrigger>
        <PopoverContent
          side={popoverSide}
          className="colormaps rounded-xl border border-border/80 shadow-xl p-0 overflow-hidden"
          style={{
            width: bivariate ? '360px' : '288px',
            maxWidth: 'calc(100vw - 1.5rem)',
            overscrollBehavior: 'contain',
            boxSizing: 'border-box',
            maxHeight: popoverSide === 'top' ? '80vh' : undefined,
          }}
        >
          <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/60 bg-muted/35">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {bivariate
                ? (zh ? '双变量色标' : 'Bivariate Colormap')
                : (zh ? '色标与分档' : 'Colormap & Scale')}
            </span>
            {!bivariate && (
              <span className="text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-background/85 border border-border/70 text-foreground/90 truncate max-w-[130px]">
                {resolvedName}{flipColormap ? ' ⇄' : ''}
              </span>
            )}
          </div>
          {bivariate
            ? <BivariateColormap size={360 - 20} />
            : <UnivariateColor />
          }
        </PopoverContent>
      </Popover>
    </div>
  );
};

export default Colormaps
