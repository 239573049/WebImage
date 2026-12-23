"use client";

import { ChevronDown, ImageIcon, Pencil, Trash2 } from "lucide-react";
import { memo, useState } from "react";

import { StoredImageView } from "@/app/image/components/stored-image-view";
import { isFinishedImage, isTurnPending } from "@/app/image/lib/image-tasks";
import { SearchInput } from "@/components/search-input";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { ImageConversation, StoredImage } from "@/store/image-conversations";

const timeFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : timeFormat.format(date);
}

/** 封面用最近一张成功的图 */
function findCover(conversation: ImageConversation): StoredImage | undefined {
  for (let index = conversation.turns.length - 1; index >= 0; index -= 1) {
    const turn = conversation.turns[index];
    const image = turn.resultsDeleted ? undefined : turn.images.find(isFinishedImage);
    if (image) return image;
  }
  return undefined;
}

type ProjectSwitcherProps = {
  conversations: ImageConversation[];
  selected: ImageConversation | null;
  isLoading: boolean;
  onSelect: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onRemove: (id: string) => void;
  onClearAll: () => void;
};

export const ProjectSwitcher = memo(function ProjectSwitcher({
  conversations,
  selected,
  isLoading,
  onSelect,
  onRename,
  onRemove,
  onClearAll,
}: ProjectSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);

  const keyword = query.trim().toLowerCase();
  const visible = keyword
    ? conversations.filter(
        (item) =>
          item.title.toLowerCase().includes(keyword) ||
          item.turns.some((turn) => turn.prompt.toLowerCase().includes(keyword)),
      )
    : conversations;

  const commitRename = () => {
    const title = editing?.title.trim();
    if (editing && title) {
      onRename(editing.id, title);
    }
    setEditing(null);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
        setEditing(null);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex h-10 min-w-0 items-center gap-1.5 rounded-xl px-2.5 text-left text-[15px] font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-4 focus-visible:ring-ring/40"
        >
          <span className="truncate">{selected?.title || "新项目"}</span>
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex max-h-[min(70dvh,560px)] w-[min(92vw,360px)] flex-col gap-2 p-2">
        <SearchInput value={query} onValueChange={setQuery} placeholder="搜索项目或提示词" />
        <div data-scroll-root className="min-h-0 flex-1 overflow-y-auto">
          {isLoading ? (
            <p className="px-2 py-6 text-center text-[13px] text-muted-foreground">正在读取项目…</p>
          ) : visible.length === 0 ? (
            <p className="px-2 py-6 text-center text-[13px] text-muted-foreground">
              {keyword ? "没有匹配的项目" : "还没有项目，生成第一张图后会出现在这里"}
            </p>
          ) : (
            <ul>
              {visible.map((conversation) => {
                const active = conversation.id === selected?.id;
                const cover = findCover(conversation);
                const pending = conversation.turns.some(isTurnPending);
                return (
                  <li
                    key={conversation.id}
                    className={cn("group flex items-center gap-1 rounded-xl pr-1", active ? "bg-primary/10" : "hover:bg-accent")}
                  >
                    {editing?.id === conversation.id ? (
                      <Input
                        autoFocus
                        aria-label="项目名称"
                        value={editing.title}
                        onChange={(event) => setEditing({ id: conversation.id, title: event.target.value })}
                        onBlur={commitRename}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing) return;
                          if (event.key === "Enter") commitRename();
                          if (event.key === "Escape") {
                            event.stopPropagation();
                            setEditing(null);
                          }
                        }}
                        className="m-1.5 h-10"
                      />
                    ) : (
                      <>
                        <button
                          type="button"
                          aria-current={active ? "true" : undefined}
                          onClick={() => {
                            onSelect(conversation.id);
                            setOpen(false);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-3 rounded-xl p-1.5 text-left outline-none focus-visible:ring-4 focus-visible:ring-ring/40"
                        >
                          <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-lg bg-muted text-muted-foreground">
                            {cover ? <StoredImageView image={cover} alt="" className="size-full" /> : <ImageIcon className="size-4" />}
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-[13px] font-medium text-foreground">{conversation.title || "未命名项目"}</span>
                            <span className="block truncate text-xs text-muted-foreground tabular-nums">
                              {pending ? <span className="text-primary">生成中</span> : formatTime(conversation.updatedAt)}
                              <span className="ml-2">{conversation.turns.length} 版</span>
                            </span>
                          </span>
                        </button>
                        <div className="flex shrink-0 transition-opacity [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:group-hover:opacity-100">
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`重命名 ${conversation.title}`}
                            onClick={() => setEditing({ id: conversation.id, title: conversation.title })}
                          >
                            <Pencil />
                          </Button>
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`删除 ${conversation.title}`}
                            className="hover:text-destructive"
                            onClick={() => {
                              setOpen(false);
                              onRemove(conversation.id);
                            }}
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {conversations.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="justify-start text-muted-foreground hover:text-destructive"
            onClick={() => {
              setOpen(false);
              onClearAll();
            }}
          >
            <Trash2 />
            清空全部项目
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
});
