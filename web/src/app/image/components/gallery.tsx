"use client";

import { Download, ImagePlus, Images } from "lucide-react";
import { memo, useMemo, useState } from "react";

import { StoredImageView } from "@/app/image/components/stored-image-view";
import { getNaturalSize } from "@/app/image/lib/image-assets";
import { aspectOf } from "@/app/image/lib/image-options";
import { isFinishedImage } from "@/app/image/lib/image-tasks";
import { SearchInput } from "@/components/search-input";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import type { ImageConversation, ImageTurn, StoredImage } from "@/store/image-conversations";

type GalleryProps = {
  conversations: ImageConversation[];
  current: ImageConversation | null;
  rowHeight: number;
  onOpen: (conversation: ImageConversation, turn: ImageTurn, index: number) => void;
  onEdit: (image: StoredImage) => void;
  onDownload: (turn: ImageTurn, image: StoredImage) => void;
};

/** 图库：把所有项目里生成成功的图片按时间铺开，行高一致、宽度随画幅变化 */
export const Gallery = memo(function Gallery({ conversations, current, rowHeight, onOpen, onEdit, onDownload }: GalleryProps) {
  const [scope, setScope] = useState<"all" | "current">("all");
  const [query, setQuery] = useState("");

  const items = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return (scope === "current" && current ? [current] : conversations)
      .flatMap((conversation) => conversation.turns.map((turn) => ({ conversation, turn })))
      .filter(({ conversation, turn }) =>
        !turn.resultsDeleted &&
        (!keyword || turn.prompt.toLowerCase().includes(keyword) || conversation.title.toLowerCase().includes(keyword)),
      )
      .sort((a, b) => b.turn.createdAt.localeCompare(a.turn.createdAt))
      .flatMap(({ conversation, turn }) =>
        turn.images.flatMap((image, index) => (isFinishedImage(image) ? [{ conversation, turn, image, index }] : [])),
      );
  }, [conversations, current, query, scope]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border p-3 sm:px-5">
        <SearchInput value={query} onValueChange={setQuery} placeholder="搜索提示词或项目名" className="min-w-40 flex-1 sm:max-w-72" />
        {current ? (
          <SegmentedControl
            aria-label="图库范围"
            value={scope}
            onValueChange={setScope}
            options={[
              { value: "all", label: "全部项目" },
              { value: "current", label: "当前项目" },
            ]}
          />
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">{items.length} 张</span>
      </div>
      {items.length === 0 ? (
        <EmptyState
          className="flex-1"
          icon={<Images />}
          title={query ? "没有匹配的图片" : "还没有生成过图片"}
          description={query ? "换个关键词试试" : "生成成功的图片会自动收进这里"}
        />
      ) : (
        <div data-scroll-root className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-5">
          <ul className="flex flex-wrap gap-2">
            {items.map(({ conversation, turn, image, index }) => {
              const natural = getNaturalSize(image.id);
              const aspect = natural ? natural[0] / natural[1] : aspectOf(turn.ratio, turn.size);
              return (
                <li
                  key={image.id}
                  className="group relative overflow-hidden rounded-lg"
                  style={{ height: rowHeight, flexGrow: aspect, flexBasis: rowHeight * aspect, maxWidth: rowHeight * aspect * 1.6 }}
                >
                  <button
                    type="button"
                    onClick={() => onOpen(conversation, turn, index)}
                    aria-label={`打开：${turn.prompt || conversation.title}`}
                    className="block size-full overflow-hidden rounded-lg outline-none focus-visible:ring-4 focus-visible:ring-ring/60 focus-visible:ring-inset"
                  >
                    <StoredImageView image={image} alt="" className="size-full" />
                  </button>
                  {/* 触屏没有悬停，点开后在创作视图里操作 */}
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 hidden items-end gap-1 bg-linear-to-t from-black/75 to-transparent p-2 pt-10 opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:flex">
                    <p className="line-clamp-2 min-w-0 flex-1 text-xs leading-4 text-white">{turn.prompt || conversation.title}</p>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="作为参考图继续修改"
                      title="作为参考图继续修改"
                      onClick={() => onEdit(image)}
                      className="pointer-events-auto text-white hover:bg-white/20 hover:text-white"
                    >
                      <ImagePlus />
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="下载"
                      title="下载"
                      onClick={() => onDownload(turn, image)}
                      className="pointer-events-auto text-white hover:bg-white/20 hover:text-white"
                    >
                      <Download />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
});
