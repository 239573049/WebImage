"use client";

import { ImagePlus } from "lucide-react";

import { Frame } from "@/app/image/components/frame";
import { RatioGlyph } from "@/app/image/components/ratio-glyph";
import { formatDimensions } from "@/app/image/lib/image-assets";
import { aspectOf } from "@/app/image/lib/image-options";
import { useElementSize } from "@/lib/hooks/use-element-size";

export type Starter = { title: string; ratio: string; prompt: string };

const STARTERS: Starter[] = [
  {
    title: "产品主图",
    ratio: "1:1",
    prompt: "一只哑光陶瓷马克杯放在浅橡木桌面上，清晨侧光，柔和阴影，背景干净留白，商业产品摄影",
  },
  {
    title: "竖版海报",
    ratio: "2:3",
    prompt: "雨夜街头撑伞的人，霓虹倒映在湿地面，电影感构图，画面上方留出标题空间",
  },
  {
    title: "宽幅插画",
    ratio: "16:9",
    prompt: "薄雾中的山谷村庄，层叠梯田，水墨与淡彩结合的手绘风格，远处有飞鸟",
  },
];

type EmptyStageProps = {
  aspect: number;
  dimensions: [number, number] | null;
  onStart: (starter: Starter) => void;
  onPickFiles: () => void;
};

const starterClass =
  "flex min-w-0 items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left outline-none transition-colors hover:border-primary/50 hover:bg-primary/5 focus-visible:ring-4 focus-visible:ring-ring/40";

/** 还没有内容时，画框实时预览即将生成的画幅 */
export function EmptyStage({ aspect, dimensions, onStart, onPickFiles }: EmptyStageProps) {
  const [areaRef, area] = useElementSize<HTMLDivElement>();
  return (
    <div className="flex h-full flex-col gap-4 p-4">
      <div ref={areaRef} className="grid min-h-0 flex-1 place-items-center">
        <Frame aspect={aspect} container={area} className="border-[1.5px] border-dashed border-border-strong">
          <div className="grid size-full place-items-center p-4 text-center">
            <div className="space-y-1.5">
              <p className="text-lg font-medium text-foreground tabular-nums">{formatDimensions(dimensions) || "自动画幅"}</p>
              <p className="text-[13px] text-muted-foreground">图片会出现在这里</p>
            </div>
          </div>
        </Frame>
      </div>
      <div className="grid shrink-0 grid-cols-2 gap-2 xl:grid-cols-4">
        {STARTERS.map((starter) => (
          <button key={starter.title} type="button" title={starter.prompt} onClick={() => onStart(starter)} className={starterClass}>
            <RatioGlyph aspect={aspectOf(starter.ratio, "")} className="text-primary" />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium text-foreground">{starter.title}</span>
              <span className="block truncate text-xs text-muted-foreground">{starter.prompt}</span>
            </span>
          </button>
        ))}
        <button type="button" onClick={onPickFiles} className={starterClass}>
          <ImagePlus className="size-5 shrink-0 text-primary" />
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-foreground">修改图片</span>
            <span className="block truncate text-xs text-muted-foreground">上传参考图，再描述改动</span>
          </span>
        </button>
      </div>
    </div>
  );
}
