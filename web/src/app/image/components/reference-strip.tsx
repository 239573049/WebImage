"use client";

import { ImagePlus, X } from "lucide-react";

import type { StoredReferenceImage } from "@/store/image-conversations";

type ReferenceStripProps = {
  references: StoredReferenceImage[];
  onPick?: () => void;
  onPreview: (index: number) => void;
  onRemove: (index: number) => void;
};

export function ReferenceStrip({ references, onPick, onPreview, onRemove }: ReferenceStripProps) {
  if (references.length === 0) {
    return onPick ? (
      <button
        type="button"
        onClick={onPick}
        className="flex h-14 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border-strong text-[13px] text-muted-foreground outline-none transition-colors hover:border-primary hover:text-primary focus-visible:ring-4 focus-visible:ring-ring/40"
      >
        <ImagePlus className="size-4" />
        添加参考图，可粘贴或拖入
      </button>
    ) : null;
  }
  return (
    <div className="flex flex-wrap gap-2">
      {references.map((image, index) => (
        <div key={`${image.name}-${index}`} className="relative size-14">
          <button
            type="button"
            onClick={() => onPreview(index)}
            aria-label={`预览参考图 ${index + 1}`}
            className="size-full overflow-hidden rounded-xl border border-border outline-none focus-visible:ring-4 focus-visible:ring-ring/40"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- data: 地址 */}
            <img src={image.dataUrl} alt="" className="size-full object-cover" />
          </button>
          <button
            type="button"
            onClick={() => onRemove(index)}
            aria-label={`移除参考图 ${index + 1}`}
            className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full border border-border bg-popover text-muted-foreground outline-none transition-colors after:absolute after:-inset-1.5 hover:text-foreground focus-visible:ring-4 focus-visible:ring-ring/40"
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
      {onPick ? (
        <button
          type="button"
          onClick={onPick}
          aria-label="继续添加参考图"
          className="grid size-14 place-items-center rounded-xl border border-dashed border-border-strong text-muted-foreground outline-none transition-colors hover:border-primary hover:text-primary focus-visible:ring-4 focus-visible:ring-ring/40"
        >
          <ImagePlus className="size-4" />
        </button>
      ) : null}
    </div>
  );
}
