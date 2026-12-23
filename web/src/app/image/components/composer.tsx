"use client";

import { ArrowUp, ImagePlus, SlidersHorizontal } from "lucide-react";
import { useState, type RefObject } from "react";

import { CountStepper, ParamControls } from "@/app/image/components/param-controls";
import { PromptInput } from "@/app/image/components/prompt-input";
import { ReferenceStrip } from "@/app/image/components/reference-strip";
import type { ImageDraftController } from "@/app/image/hooks/use-image-draft";
import { ratioLabel } from "@/app/image/lib/image-options";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";

type ComposerProps = {
  controller: ImageDraftController;
  /** 提交后会成为当前项目的第几版 */
  nextVersion: number;
  /** 剩余额度，仅管理员可见 */
  quota: string | null;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onPickFiles: () => void;
  onPreviewReference: (index: number) => void;
  onSubmit: () => void;
};

/** 桌面端：左侧常驻的创作面板 */
export function ComposerPanel({ controller, nextVersion, quota, textareaRef, onPickFiles, onPreviewReference, onSubmit }: ComposerProps) {
  const { draft, patch, addFiles, removeReference } = controller;
  const hasReferences = draft.references.length > 0;
  return (
    <aside aria-label="创作面板" className="surface flex w-[340px] shrink-0 flex-col overflow-hidden rounded-2xl">
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
        <div className="space-y-2">
          <PromptInput
            value={draft.prompt}
            hasReferences={hasReferences}
            textareaRef={textareaRef}
            onChange={(prompt) => patch({ prompt })}
            onFiles={addFiles}
            onSubmit={onSubmit}
            className="field-sizing-content max-h-72 min-h-36 resize-none text-[15px] leading-6"
          />
          <ReferenceStrip
            references={draft.references}
            onPick={onPickFiles}
            onPreview={onPreviewReference}
            onRemove={removeReference}
          />
        </div>
        <ParamControls controller={controller} />
      </div>
      <div className="space-y-2.5 border-t border-border p-4">
        <div className="flex items-center gap-3">
          <CountStepper controller={controller} />
          <Button className="min-w-0 flex-1 px-2" disabled={!draft.prompt.trim()} onClick={onSubmit}>
            {hasReferences ? "修改" : "生成"} {draft.count} 张
          </Button>
        </div>
        <div className="flex justify-between gap-3 text-xs text-muted-foreground tabular-nums">
          <span>{nextVersion > 1 ? `将存为第 ${nextVersion} 版` : "将新建一个项目"}</span>
          {quota ? <span>剩余额度 {quota}</span> : null}
        </div>
      </div>
    </aside>
  );
}

/** 窄屏：底部输入条，参数收进抽屉 */
export function ComposerBar({ controller, quota, textareaRef, onPickFiles, onPreviewReference, onSubmit }: ComposerProps) {
  const { draft, patch, addFiles, removeReference } = controller;
  const [isSheetOpen, setIsSheetOpen] = useState(false);
  const hasReferences = draft.references.length > 0;
  return (
    <div className="surface-raised shrink-0 space-y-2 rounded-2xl p-2">
      {hasReferences ? (
        <div className="px-1 pt-2">
          <ReferenceStrip references={draft.references} onPreview={onPreviewReference} onRemove={removeReference} />
        </div>
      ) : null}
      <PromptInput
        value={draft.prompt}
        hasReferences={hasReferences}
        textareaRef={textareaRef}
        onChange={(prompt) => patch({ prompt })}
        onFiles={addFiles}
        onSubmit={onSubmit}
        // 16px 起步，避免 iOS 聚焦时自动放大页面
        className="field-sizing-content max-h-36 min-h-11 resize-none border-0 bg-transparent px-2 text-base leading-6 hover:bg-transparent focus-visible:ring-0"
      />
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="icon" aria-label="添加参考图" onClick={onPickFiles}>
          <ImagePlus />
        </Button>
        <Button variant="secondary" className="h-9 min-w-0 shrink tabular-nums" onClick={() => setIsSheetOpen(true)}>
          <SlidersHorizontal />
          <span className="truncate">{ratioLabel(draft.ratio)} · {draft.count} 张</span>
        </Button>
        <Button
          size="icon"
          className="ml-auto"
          aria-label={hasReferences ? "修改参考图" : "生成图片"}
          disabled={!draft.prompt.trim()}
          onClick={onSubmit}
        >
          <ArrowUp />
        </Button>
      </div>

      <Sheet open={isSheetOpen} onOpenChange={setIsSheetOpen}>
        <SheetContent side="bottom" className="max-h-[85dvh] gap-0 pb-[env(safe-area-inset-bottom)]">
          <SheetHeader>
            <SheetTitle>生成参数</SheetTitle>
            <SheetDescription className={quota ? "tabular-nums" : "sr-only"}>
              {quota ? `剩余额度 ${quota}` : "设置画幅、清晰度、质量、模型和张数"}
            </SheetDescription>
          </SheetHeader>
          <div className="space-y-5 overflow-y-auto px-4 pb-6">
            <ParamControls controller={controller} />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[13px] font-medium text-foreground">张数</span>
              <CountStepper controller={controller} />
            </div>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
