'use client';

import React from "react";
import './css/MetaData.css'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { Button } from "@/components/ui/button-enhanced"
import { useLanguageStore } from "@/lib/i18n"
import { usePlotStore } from "@/stores/PlotStore"

export const defaultAttributes = [
    "long_name",
    "description",
    "units",
    "_ARRAY_DIMENSIONS"
]

export function renderAttributes(
  data: Record<string, any> = {},
  defaultAttributes: string[] = []
): React.ReactNode {
  const keys = Object.keys(data);
  if (keys.length === 0) return [];
  // Order default attributes first
  const orderedKeys = [
    ...defaultAttributes.filter((key) => key in data),
    ...Object.keys(data).filter((key) => !defaultAttributes.includes(key)),
  ];

  return orderedKeys.map((key) => {
    const value = data[key];
    const isDefault = defaultAttributes.includes(key);
    return (
      <React.Fragment key={key}>
        <div
          className={`font-mono ${
            isDefault ? 'font-semibold' : 'text-[var(--muted-foreground)]'
          }`}
        >
          {key}:
        </div>
        <div className="font-mono whitespace-pre-wrap break-words md:col-start-2 md:row-start-auto pl-4 md:pl-2"
          style={{ overflowWrap: 'anywhere' }}
        >
          {typeof value === 'object'
            ? JSON.stringify(value, (_key, val) =>
              typeof val === 'bigint' ? parseInt(val.toString()) : val)
            : String(value)
            }
        </div>
      </React.Fragment>
    );
  });
}

const Metadata = ({ variable }: { data: Record<string, any>, variable: string | undefined, isMobile?: boolean }) => {
    const zh = useLanguageStore((s) => s.language === "zh");
    const setShowMetaModal = usePlotStore((s) => s.setShowMetaModal);

    return (
        <Tooltip delayDuration={400}>
            <TooltipTrigger asChild>
                <Button
                    variant={variable === "Attributes" ? "default" : "ghost"}
                    size="icon"
                    className="size-6 w-auto cursor-pointer px-2"
                    tabIndex={0}
                    onClick={() => setShowMetaModal(true)}
                >
                    {variable === "Attributes" ? (zh ? "属性" : "Attributes") : variable}
                </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="start">
                <span>{zh ? "查看变量属性与文件结构" : "Inspect Variable Attributes & Structure"}</span>
            </TooltipContent>
        </Tooltip>
    );
};

export default Metadata;