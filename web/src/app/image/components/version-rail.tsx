"use client";

import { ImageOff, TriangleAlert } from "lucide-react";
import { memo, useEffect, useRef } from "react";

import { StoredImageView } from "@/app/image/components/stored-image-view";
import { isFinishedImage } from "@/app/image/lib/image-tasks";
import { cn } from "@/lib/utils";
import type { ImageTurn, StoredImage } from "@/store/image-conversations";

const MAX_TILES = 6;

type VersionRailProps = {
  turns: ImageTurn[];
  selectedTurnId: string;
  selectedIndex: number | null;
  vertical: boolean;
  onSelect: (turn: ImageTurn, index: number | null) => void;
};

const tileClass =
  "relative block size-12 shrink-0 overflow-hidden rounded-lg bg-muted outline-none focus-visible:ring-4 focus-visible:ring-ring/50";

function TileContent({ image }: { image: StoredImage }) {
  if (isFinishedImage(image)) {
    return <StoredImageView image={image} alt="" className="size-full" />;
  }
  return (
    <span className="grid size-full place-items-center">
      {image.status === "error" ? (
        <TriangleAlert className="size-4 text-destructive" />
      ) : (
        <span className="size-2 animate-pulse rounded-full bg-primary motion-reduce:animate-none" />
      )}
    </span>
  );
}

const tileStatus = (image: StoredImage) =>
  image.status === "error" ? "，生成失败" : image.status === "loading" ? "，生成中" : "";

/** 版本条：每次提交是一版，最新的排在最前 */
export const VersionRail = memo(function VersionRail({ turns, selectedTurnId, selectedIndex, vertical, onSelect }: VersionRailProps) {
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    navRef.current
      ?.querySelector('[data-current="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selectedTurnId, selectedIndex]);

  return (
    <nav
      ref={navRef}
      aria-label="版本"
      data-scroll-root
      className={cn(
        "shrink-0",
        vertical
          ? "w-[132px] space-y-3 overflow-y-auto border-l border-border p-2.5"
          : "hide-scrollbar flex gap-3 overflow-x-auto border-t border-border p-2.5",
      )}
    >
      {turns
        .map((turn, turnIndex) => ({ turn, version: turnIndex + 1 }))
        .reverse()
        .map(({ turn, version }) => {
          const isCurrent = turn.id === selectedTurnId;
          const overflow = turn.images.length > MAX_TILES;
          const tiles = overflow ? turn.images.slice(0, MAX_TILES - 1) : turn.images;
          const hasHiddenSelection = isCurrent && selectedIndex !== null && selectedIndex >= tiles.length;
          return (
            <section
              key={turn.id}
              data-current={isCurrent}
              aria-label={`第 ${version} 版`}
              className={cn("rounded-xl p-1.5", isCurrent && "bg-primary/8", !vertical && "shrink-0")}
            >
              <button
                type="button"
                aria-current={isCurrent && (selectedIndex === null || turn.resultsDeleted) ? "true" : undefined}
                onClick={() => onSelect(turn, turn.images.length > 1 ? null : 0)}
                className={cn(
                  "mb-1.5 block w-full rounded-md px-0.5 text-left text-xs tabular-nums outline-none focus-visible:ring-4 focus-visible:ring-ring/50",
                  isCurrent ? "font-medium text-primary" : "text-muted-foreground hover:text-foreground",
                )}
              >
                第 {version} 版
              </button>
              <div className={vertical ? "grid grid-cols-2 gap-1" : "flex gap-1"}>
                {turn.resultsDeleted ? (
                  <button type="button" aria-label={`第 ${version} 版，图片已删除`} onClick={() => onSelect(turn, 0)} className={tileClass}>
                    <ImageOff className="mx-auto size-4 text-muted-foreground" />
                  </button>
                ) : (
                  <>
                    {tiles.map((image, index) => {
                      const selected = isCurrent && selectedIndex === index;
                      return (
                        <button
                          key={image.id}
                          type="button"
                          aria-label={`第 ${version} 版第 ${index + 1} 张${tileStatus(image)}`}
                          aria-current={selected ? "true" : undefined}
                          onClick={() => onSelect(turn, index)}
                          className={cn(tileClass, selected && "ring-2 ring-primary")}
                        >
                          <TileContent image={image} />
                        </button>
                      );
                    })}
                    {overflow ? (
                      <button
                        type="button"
                        aria-label={`查看第 ${version} 版全部 ${turn.images.length} 张`}
                        onClick={() => onSelect(turn, null)}
                        className={cn(
                          tileClass,
                          "text-xs font-medium text-muted-foreground tabular-nums hover:text-foreground",
                          hasHiddenSelection && "ring-2 ring-primary",
                        )}
                      >
                        +{turn.images.length - tiles.length}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            </section>
          );
        })}
    </nav>
  );
});
