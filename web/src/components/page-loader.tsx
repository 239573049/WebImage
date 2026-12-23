"use client";

import { DotMatrixLoader } from "@/components/arc/dot-matrix-loader/dot-matrix-loader";
import { cn } from "@/lib/utils";

/** 页面级加载占位（鉴权校验、首屏数据），使用 Arc Pro 点阵加载动画 */
export function PageLoader({ className, label = "加载中" }: { className?: string; label?: string }) {
  return (
    <div className={cn("flex min-h-[40vh] flex-1 items-center justify-center text-primary", className)}>
      <DotMatrixLoader variant="wave" size={32} label={label} />
    </div>
  );
}
