"use client";

import type { ReactNode } from "react";

import { fitBox, type Box } from "@/app/image/lib/frame-geometry";
import { cn } from "@/lib/utils";

type FrameProps = {
  aspect: number;
  container: Box;
  className?: string;
  children: ReactNode;
};

/** 舞台中央的画框：按画幅放到最大，画幅变化时平滑变形 */
export function Frame({ aspect, container, className, children }: FrameProps) {
  const { width, height } = fitBox(aspect, container);
  if (width === 0) {
    return null;
  }
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-xl transition-[width,height] duration-300 ease-(--ease-out) motion-reduce:transition-none",
        className,
      )}
      style={{ width, height }}
    >
      {children}
    </div>
  );
}
