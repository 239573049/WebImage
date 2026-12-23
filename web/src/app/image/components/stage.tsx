"use client";

import { Columns2, Copy, Download, ImagePlus, LayoutGrid, RotateCcw, SlidersHorizontal, Trash2 } from "lucide-react";
import { memo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { Frame } from "@/app/image/components/frame";
import { FailedImage, LoadingImage } from "@/app/image/components/pending-image";
import { StoredImageView } from "@/app/image/components/stored-image-view";
import {
  formatBase64Size,
  formatDimensions,
  formatDuration,
  getNaturalSize,
  getStoredImageSrc,
} from "@/app/image/lib/image-assets";
import { QUALITY_OPTIONS, aspectOf, parseSize, ratioLabel } from "@/app/image/lib/image-options";
import { isFinishedImage } from "@/app/image/lib/image-tasks";
import { fitGrid } from "@/app/image/lib/frame-geometry";
import { ImageCompare } from "@/components/arc/image-compare/image-compare";
import { Tooltip } from "@/components/motion/tooltip";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useElementSize } from "@/lib/hooks/use-element-size";
import { cn } from "@/lib/utils";
import type { ImageTurn, StoredImage, StoredReferenceImage } from "@/store/image-conversations";

export type StageActions = {
  focusImage: (turn: ImageTurn, index: number | null) => void;
  openLightbox: (turn: ImageTurn, imageId: string) => void;
  editImage: (image: StoredImage) => void;
  downloadImage: (turn: ImageTurn, image: StoredImage) => void;
  downloadTurn: (turn: ImageTurn) => void;
  retryImage: (turn: ImageTurn, image: StoredImage) => void;
  resumeImage: (turn: ImageTurn, image: StoredImage) => void;
  regenerate: (turn: ImageTurn) => void;
  reuse: (turn: ImageTurn) => void;
  removeFailed: (turn: ImageTurn) => void;
  removeImage: (turn: ImageTurn, image: StoredImage) => void;
  removeTurn: (turn: ImageTurn) => void;
};

type StageProps = {
  turn: ImageTurn;
  version: number;
  /** 正在看第几张；null 表示整版总览 */
  index: number | null;
  actions: StageActions;
};

const GRID_GAP = 12;

export const Stage = memo(function Stage({ turn, version, index, actions }: StageProps) {
  const [areaRef, area] = useElementSize<HTMLDivElement>();
  // 对比状态绑定在具体图片上，切到别的图自动退出
  const [comparingId, setComparingId] = useState<string | null>(null);
  const [, refreshNaturalSize] = useState(0);

  const image = index === null || turn.resultsDeleted ? null : turn.images[index];
  const natural = image ? getNaturalSize(image.id) : undefined;
  const requestedAspect = aspectOf(turn.ratio, turn.size);
  const canCompare = Boolean(image && isFinishedImage(image) && turn.referenceImages.length > 0);
  const isComparing = canCompare && comparingId === image?.id;

  let content: ReactNode;
  if (turn.resultsDeleted) {
    content = <p className="text-sm text-muted-foreground">这一版的图片已删除，仍可复用它的参数。</p>;
  } else if (!image) {
    content = <Overview turn={turn} aspect={requestedAspect} area={area} actions={actions} />;
  } else if (isFinishedImage(image)) {
    const aspect = natural ? natural[0] / natural[1] : requestedAspect;
    content = isComparing ? (
      <CompareView key={image.id} image={image} references={turn.referenceImages} aspect={aspect} area={area} />
    ) : (
      <Frame aspect={aspect} container={area} className="bg-muted">
        <button
          type="button"
          onClick={() => actions.openLightbox(turn, image.id)}
          aria-label="全屏查看"
          className="block size-full cursor-zoom-in rounded-xl outline-none focus-visible:ring-4 focus-visible:ring-ring/60 focus-visible:ring-inset"
        >
          <StoredImageView
            key={image.id}
            image={image}
            alt={turn.prompt || `第 ${version} 版图片`}
            eager
            className="size-full object-contain"
            onNaturalSize={() => refreshNaturalSize((count) => count + 1)}
          />
        </button>
      </Frame>
    );
  } else {
    content = (
      <Frame aspect={requestedAspect} container={area}>
        {image.status === "error" ? (
          <FailedImage
            turn={turn}
            image={image}
            onRetry={() => actions.retryImage(turn, image)}
            onResume={() => actions.resumeImage(turn, image)}
          />
        ) : (
          <LoadingImage turn={turn} image={image} />
        )}
      </Frame>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 p-3 sm:p-5">
        <div ref={areaRef} className="grid size-full place-items-center">
          {content}
        </div>
      </div>
      <Caption
        turn={turn}
        version={version}
        image={image}
        actions={actions}
        isComparing={isComparing}
        onToggleCompare={canCompare ? () => setComparingId(isComparing ? null : (image?.id ?? null)) : undefined}
      />
    </div>
  );
});

function Overview({ turn, aspect, area, actions }: {
  turn: ImageTurn;
  aspect: number;
  area: { width: number; height: number };
  actions: StageActions;
}) {
  const grid = fitGrid(turn.images.length, aspect, area, GRID_GAP, 150);
  if (grid.width === 0) {
    return null;
  }
  const dense = grid.height < 130;
  return (
    <div data-scroll-root className={cn("max-h-full", grid.scrolls && "size-full overflow-y-auto")}>
      <div
        className="grid justify-center"
        style={{ gap: GRID_GAP, gridTemplateColumns: `repeat(${grid.columns}, ${grid.width}px)` }}
      >
        {turn.images.map((image, index) => (
          <div key={image.id} className="overflow-hidden rounded-xl" style={{ height: grid.height }}>
            {isFinishedImage(image) ? (
              <button
                type="button"
                onClick={() => actions.focusImage(turn, index)}
                aria-label={`查看第 ${index + 1} 张`}
                className="group block size-full overflow-hidden rounded-xl outline-none focus-visible:ring-4 focus-visible:ring-ring/60 focus-visible:ring-inset"
              >
                <StoredImageView
                  image={image}
                  alt={`第 ${index + 1} 张`}
                  className="size-full transition-[filter] duration-150 group-hover:brightness-90"
                />
              </button>
            ) : image.status === "error" ? (
              <FailedImage
                compact
                dense={dense}
                turn={turn}
                image={image}
                onRetry={() => actions.retryImage(turn, image)}
                onResume={() => actions.resumeImage(turn, image)}
              />
            ) : (
              <LoadingImage compact dense={dense} turn={turn} image={image} />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function CompareView({ image, references, aspect, area }: {
  image: StoredImage;
  references: StoredReferenceImage[];
  aspect: number;
  area: { width: number; height: number };
}) {
  const [referenceIndex, setReferenceIndex] = useState(0);
  const [orientation, setOrientation] = useState<"horizontal" | "vertical">("horizontal");
  const reference = references[referenceIndex] ?? references[0];
  return (
    <div className="flex flex-col items-center gap-3">
      <Frame aspect={aspect} container={{ width: area.width, height: area.height - 48 }}>
        <ImageCompare
          // eslint-disable-next-line @next/next/no-img-element -- data: 地址
          before={<img src={reference.dataUrl} alt="参考图" />}
          // eslint-disable-next-line @next/next/no-img-element -- blob: 地址
          after={<img src={getStoredImageSrc(image)} alt="生成结果" />}
          labels={["参考图", "生成结果"]}
          label="拖动分隔线，对比参考图与生成结果"
          orientation={orientation}
          aspectRatio="auto"
          className="h-full"
        />
      </Frame>
      <div className="flex h-9 items-center gap-2">
        <SegmentedControl
          aria-label="对比方向"
          size="sm"
          value={orientation}
          onValueChange={setOrientation}
          options={[
            { value: "horizontal", label: "左右" },
            { value: "vertical", label: "上下" },
          ]}
        />
        {references.length > 1
          ? references.map((item, index) => (
              <button
                key={`${item.name}-${index}`}
                type="button"
                aria-label={`与参考图 ${index + 1} 对比`}
                aria-pressed={index === referenceIndex}
                onClick={() => setReferenceIndex(index)}
                className={cn(
                  "size-9 overflow-hidden rounded-lg border-2 outline-none focus-visible:ring-4 focus-visible:ring-ring/40",
                  index === referenceIndex ? "border-primary" : "border-transparent opacity-60 hover:opacity-100",
                )}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- data: 地址 */}
                <img src={item.dataUrl} alt="" className="size-full object-cover" />
              </button>
            ))
          : null}
      </div>
    </div>
  );
}

function IconAction({ label, destructive, active, onClick, children }: {
  label: string;
  destructive?: boolean;
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip content={label} side="top">
      <Button
        variant={active ? "tinted" : "ghost"}
        size="icon"
        aria-label={label}
        aria-pressed={active}
        onClick={onClick}
        className={cn(destructive && "hover:text-destructive")}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

function Caption({ turn, version, image, actions, isComparing, onToggleCompare }: {
  turn: ImageTurn;
  version: number;
  image: StoredImage | null;
  actions: StageActions;
  isComparing: boolean;
  onToggleCompare?: () => void;
}) {
  const finished = turn.resultsDeleted ? [] : turn.images.filter(isFinishedImage);
  const failedCount = turn.resultsDeleted ? 0 : turn.images.filter((item) => item.status === "error").length;
  const isFinished = Boolean(image && isFinishedImage(image));
  const requested = parseSize(turn.size);
  const quality = QUALITY_OPTIONS.find((option) => option.value === turn.quality)?.label ?? turn.quality;
  const facts = [
    turn.model,
    ratioLabel(turn.ratio),
    formatDimensions((image && getNaturalSize(image.id)) || requested),
    turn.quality === "auto" ? "" : `质量${quality}`,
    image?.durationMs != null ? formatDuration(image.durationMs) : "",
    formatBase64Size(image?.b64_json),
  ].filter(Boolean);

  return (
    <div className="shrink-0 space-y-2 border-t border-border px-3 py-3 sm:px-5">
      <div className="flex min-h-8 items-start gap-3">
        <PromptText turn={turn} revised={image?.revised_prompt} />
        {turn.images.length > 1 && image ? (
          <Button size="sm" variant="secondary" onClick={() => actions.focusImage(turn, null)}>
            <LayoutGrid />
            看整版
          </Button>
        ) : null}
      </div>
      <div className="flex flex-col gap-x-4 gap-y-1 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 flex-wrap gap-x-3 text-xs leading-5 text-muted-foreground tabular-nums">
          <span>
            第 {version} 版
            {image && turn.images.length > 1 ? `，第 ${turn.images.indexOf(image) + 1} / ${turn.images.length} 张` : ""}
          </span>
          {facts.map((fact) => (
            <span key={fact}>{fact}</span>
          ))}
        </div>
        <div className="-mr-2 flex shrink-0 items-center self-end">
          {failedCount > 0 && failedCount < turn.images.length ? (
            <Button size="sm" variant="ghost" onClick={() => actions.removeFailed(turn)}>
              移除 {failedCount} 张失败
            </Button>
          ) : null}
          {image && isFinished ? (
            <>
              <IconAction label="作为参考图继续修改" onClick={() => actions.editImage(image)}>
                <ImagePlus />
              </IconAction>
              {onToggleCompare ? (
                <IconAction label={isComparing ? "退出对比" : "与参考图对比"} active={isComparing} onClick={onToggleCompare}>
                  <Columns2 />
                </IconAction>
              ) : null}
              <IconAction label="下载" onClick={() => actions.downloadImage(turn, image)}>
                <Download />
              </IconAction>
            </>
          ) : null}
          {!image && finished.length > 0 ? (
            <IconAction label={`下载整版（${finished.length} 张）`} onClick={() => actions.downloadTurn(turn)}>
              <Download />
            </IconAction>
          ) : null}
          {turn.prompt ? (
            <>
              <IconAction label="用相同参数再来一版" onClick={() => actions.regenerate(turn)}>
                <RotateCcw />
              </IconAction>
              <IconAction label="把提示词和参数填回面板" onClick={() => actions.reuse(turn)}>
                <SlidersHorizontal />
              </IconAction>
            </>
          ) : null}
          {image && turn.images.length > 1 ? (
            <IconAction label="删除这张图片" destructive onClick={() => actions.removeImage(turn, image)}>
              <Trash2 />
            </IconAction>
          ) : (
            <IconAction label="删除这一版" destructive onClick={() => actions.removeTurn(turn)}>
              <Trash2 />
            </IconAction>
          )}
        </div>
      </div>
    </div>
  );
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("已复制");
  } catch {
    toast.error("复制失败，请手动选中文字复制");
  }
}

/** 提示词最多两行，点开看全文；模型改写过提示词时一并展示 */
function PromptText({ turn, revised }: { turn: ImageTurn; revised?: string }) {
  if (!turn.prompt) {
    return <p className="min-w-0 flex-1 text-sm text-muted-foreground">这一版的提示词已删除</p>;
  }
  const sections = [
    { title: "提示词", text: turn.prompt },
    ...(revised && revised !== turn.prompt ? [{ title: "模型改写后的提示词", text: revised }] : []),
  ];
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="查看完整提示词"
          className="min-w-0 flex-1 rounded-md text-left text-sm leading-6 text-foreground outline-none hover:text-primary focus-visible:ring-4 focus-visible:ring-ring/40"
        >
          <span className="line-clamp-2 break-words">{turn.prompt}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="max-h-[50dvh] w-[min(92vw,460px)] space-y-4 overflow-y-auto p-4">
        {sections.map((section) => (
          <div key={section.title} className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">{section.title}</span>
              <Button size="icon-sm" variant="ghost" aria-label={`复制${section.title}`} onClick={() => void copyText(section.text)}>
                <Copy />
              </Button>
            </div>
            <p className="text-sm leading-6 break-words whitespace-pre-wrap">{section.text}</p>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
