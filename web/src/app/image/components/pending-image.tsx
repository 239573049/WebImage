"use client";

import { useSyncExternalStore } from "react";

import { describeProgress, isTimeoutError } from "@/app/image/lib/image-tasks";
import { DotMatrixLoader } from "@/components/arc/dot-matrix-loader/dot-matrix-loader";
import { TextShimmer } from "@/components/arc/text-shimmer/text-shimmer";
import { Button } from "@/components/ui/button";
import type { ImageTurn, StoredImage } from "@/store/image-conversations";

const TICK_MS = 500;

function subscribeTick(notify: () => void) {
  const timer = window.setInterval(notify, TICK_MS);
  return () => window.clearInterval(timer);
}

/** 每 500ms 只重渲染这一个标签，不牵连外层 */
function Elapsed({ seconds, updatedAt }: { seconds: number; updatedAt?: number }) {
  const now = useSyncExternalStore(
    subscribeTick,
    () => Math.floor(Date.now() / TICK_MS) * TICK_MS,
    () => 0,
  );
  const total = updatedAt ? seconds + Math.max(0, now - updatedAt) / 1000 : seconds;
  return <span className="text-xs text-muted-foreground tabular-nums">{total.toFixed(1)}s</span>;
}

/** compact 用于总览格子；dense 用于高度放不下完整内容的格子（例如 3:1 的自定义画幅） */
type PendingImageProps = { turn: ImageTurn; image: StoredImage; compact?: boolean; dense?: boolean };

export function LoadingImage({ turn, image, compact, dense }: PendingImageProps) {
  const progress = describeProgress(turn, image);
  return (
    <div className="flex size-full flex-col items-center justify-center gap-3 bg-muted p-3 text-center">
      {dense ? null : (
        <DotMatrixLoader
          variant={progress.queued ? "wave" : "ripple"}
          progress={progress.fraction}
          size={compact ? 32 : 52}
          label={progress.label}
        />
      )}
      <TextShimmer as="p" active={!progress.queued} className={compact ? "text-xs" : "text-sm"}>
        {progress.label}
      </TextShimmer>
      {!dense && image.elapsedSecs != null ? <Elapsed seconds={image.elapsedSecs} updatedAt={image.elapsedUpdatedAt} /> : null}
    </div>
  );
}

type FailedImageProps = PendingImageProps & {
  onRetry: () => void;
  onResume: () => void;
};

export function FailedImage({ turn, image, compact, dense, onRetry, onResume }: FailedImageProps) {
  const size = compact ? "sm" : "default";
  return (
    <div
      title={dense ? image.error : undefined}
      className="flex size-full flex-col items-center justify-center gap-3 overflow-hidden rounded-xl border border-destructive/25 bg-destructive/8 p-3 text-center"
    >
      {dense && turn.prompt ? null : (
        <p
          className={
            compact ? "line-clamp-3 text-xs text-destructive" : "line-clamp-6 max-w-md text-sm leading-6 break-words text-destructive"
          }
        >
          {image.error || "生成失败"}
        </p>
      )}
      {turn.prompt ? (
        <div className="flex flex-wrap justify-center gap-2">
          {isTimeoutError(image) ? (
            <Button size={size} variant="secondary" onClick={onResume}>
              继续等待
            </Button>
          ) : null}
          <Button size={size} variant="tinted-destructive" onClick={onRetry}>
            重新生成
          </Button>
        </div>
      ) : null}
    </div>
  );
}
