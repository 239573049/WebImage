"use client";

import { ImagePlus, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { toast } from "sonner";

import { ComposerBar, ComposerPanel } from "@/app/image/components/composer";
import { EmptyStage, type Starter } from "@/app/image/components/empty-stage";
import { Gallery } from "@/app/image/components/gallery";
import { ProjectSwitcher } from "@/app/image/components/project-switcher";
import { Stage, type StageActions } from "@/app/image/components/stage";
import { VersionRail } from "@/app/image/components/version-rail";
import { useImageDraft } from "@/app/image/hooks/use-image-draft";
import { useImageWorkspace } from "@/app/image/hooks/use-image-workspace";
import { downloadStoredImage, storedImageToReference, toLightboxItem, type LightboxItem } from "@/app/image/lib/image-assets";
import { isFinishedImage } from "@/app/image/lib/image-tasks";
import { useSettingsStore } from "@/app/settings/store";
import { MorphLoader } from "@/components/arc/morph-loader/morph-loader";
import { ImageLightbox } from "@/components/image-lightbox";
import { PageLoader } from "@/components/page-loader";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { fetchAccounts } from "@/lib/api";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import { useAuthGuard } from "@/lib/use-auth-guard";
import type { ImageConversation, ImageTurn, StoredImage } from "@/store/image-conversations";

/** index 为 null 表示整版总览。按序号而不是图片 ID 记录，重新生成单张后仍停在原位 */
type Selection = { turnId: string; index: number | null };

type Confirmation = { title: string; description: string; onConfirm: () => void };

const NO_TURNS: ImageTurn[] = [];

const errorMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

/** 管理员可见的剩余额度；普通用户没有权限读取账号列表 */
function useQuota(isAdmin: boolean) {
  const [quota, setQuota] = useState<string | null>(null);
  const refresh = useCallback(() => {
    if (!isAdmin) {
      return;
    }
    fetchAccounts()
      .then((data) => {
        const total = data.items
          .filter((account) => account.status !== "禁用")
          .reduce((sum, account) => sum + Math.max(0, account.quota), 0);
        setQuota(String(total));
      })
      .catch(() => {
        // 额度只是参考信息，读取失败时保留上一次的值
      });
  }, [isAdmin]);

  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  return [quota, refresh] as const;
}

function ImageStudio({ isAdmin }: { isAdmin: boolean }) {
  // 侧栏展开时内容区还要减去 16rem，再窄就放不下面板 + 画框 + 版本条
  const isWide = useMediaQuery("(min-width: 1180px)");
  const [quota, refreshQuota] = useQuota(isAdmin);
  const resumeWaitSecs = useSettingsStore((state) => Number(state.config?.image_timeout_retry_secs) || 30);
  const workspace = useImageWorkspace({ resumeWaitSecs, onSettled: refreshQuota });
  const controller = useImageDraft();

  const [view, setView] = useState<"create" | "gallery">("create");
  const [selection, setSelection] = useState<Selection | null>(null);
  const [lightbox, setLightbox] = useState<{ images: LightboxItem[]; index: number } | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { selected, submit, select, retryImage, resumeImage, removeImages, removeTurn, removeConversation, clearAll } = workspace;
  const { draft, resolved, addReferences, addFiles, clearInputs, loadFromTurn, patch } = controller;
  const selectedId = selected?.id ?? null;

  // 没有手动选择时跟随最新一版；多张先看整版
  const turns = selected?.turns ?? NO_TURNS;
  const turnIndex = turns.findIndex((item) => item.id === selection?.turnId);
  const version = turnIndex >= 0 ? turnIndex + 1 : turns.length;
  const turn: ImageTurn | undefined = turns[version - 1];
  const imageCount = turn?.images.length ?? 0;
  const wantedIndex = turnIndex >= 0 && selection ? selection.index : null;
  const imageIndex = imageCount <= 1 ? 0 : wantedIndex === null ? null : Math.min(wantedIndex, imageCount - 1);

  // 打开状态和文案分开存：关闭动画期间文案仍需保留
  const confirm = useCallback((next: Confirmation) => {
    setConfirmation(next);
    setIsConfirming(true);
  }, []);

  const focusPrompt = useCallback(() => {
    setView("create");
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  const openProject = useCallback(
    (id: string | null) => {
      select(id);
      setSelection(null);
      setView("create");
    },
    [select],
  );

  const startProject = useCallback(() => {
    openProject(null);
    clearInputs();
    focusPrompt();
  }, [clearInputs, focusPrompt, openProject]);

  const pickFiles = useCallback(() => fileInputRef.current?.click(), []);

  const editImage = useCallback(
    async (image: StoredImage) => {
      try {
        addReferences([await storedImageToReference(image)]);
        focusPrompt();
        toast.success("已加入参考图，描述要修改的地方即可");
      } catch (error) {
        toast.error(errorMessage(error, "读取图片失败"));
      }
    },
    [addReferences, focusPrompt],
  );

  const downloadImage = useCallback(async (source: ImageTurn, image: StoredImage) => {
    try {
      await downloadStoredImage(image, `image-${source.id}-${source.images.indexOf(image) + 1}`);
    } catch (error) {
      toast.error(errorMessage(error, "下载失败"));
    }
  }, []);

  const submitRequest = useCallback(
    async (request: Parameters<typeof submit>[0]) => {
      setSelection(null);
      setView("create");
      try {
        await submit(request);
      } catch (error) {
        toast.error(errorMessage(error, "保存项目失败"));
      }
    },
    [submit],
  );

  const handleSubmit = () => {
    const prompt = draft.prompt.trim();
    if (!prompt) {
      return;
    }
    clearInputs();
    void submitRequest({
      prompt,
      model: draft.model,
      referenceImages: draft.references,
      count: draft.count,
      size: resolved.size,
      ratio: draft.ratio,
      tier: resolved.tier,
      quality: draft.quality,
    });
  };

  const selectImage = useCallback((target: ImageTurn, index: number | null) => {
    setSelection({ turnId: target.id, index });
  }, []);

  const actions = useMemo<StageActions>(
    () => ({
      focusImage: selectImage,
      openLightbox: (source, imageId) => {
        const images = source.images.filter(isFinishedImage);
        setLightbox({ images: images.map(toLightboxItem), index: images.findIndex((image) => image.id === imageId) });
      },
      editImage: (image) => void editImage(image),
      downloadImage: (source, image) => void downloadImage(source, image),
      downloadTurn: async (source) => {
        for (const image of source.images.filter(isFinishedImage)) {
          await downloadImage(source, image);
        }
      },
      retryImage: (source, image) => {
        if (selectedId) void retryImage(selectedId, source.id, image.id);
      },
      resumeImage: (source, image) => {
        if (selectedId) void resumeImage(selectedId, source.id, image);
      },
      regenerate: (source) =>
        void submitRequest({
          prompt: source.prompt,
          model: source.model,
          referenceImages: source.referenceImages,
          count: Math.max(1, source.count),
          size: source.size,
          ratio: source.ratio,
          tier: source.tier,
          quality: source.quality,
        }),
      reuse: (source) => {
        loadFromTurn(source);
        focusPrompt();
      },
      removeFailed: (source) => {
        if (selectedId) void removeImages(selectedId, source.id, (image) => image.status === "error");
      },
      removeImage: (source, image) =>
        confirm({
          title: "删除这张图片？",
          description: "删除后无法恢复，同一版的其他图片不受影响。",
          onConfirm: () => {
            if (selectedId) void removeImages(selectedId, source.id, (item) => item.id === image.id);
          },
        }),
      removeTurn: (source) =>
        confirm({
          title: "删除这一版？",
          description: "这一版的提示词和全部图片都会删除，无法恢复。",
          onConfirm: () => {
            if (selectedId) void removeTurn(selectedId, source.id);
          },
        }),
    }),
    [
      confirm,
      downloadImage,
      editImage,
      focusPrompt,
      loadFromTurn,
      removeImages,
      removeTurn,
      resumeImage,
      retryImage,
      selectImage,
      selectedId,
      submitRequest,
    ],
  );

  const confirmRemoveProject = useCallback(
    (id: string) =>
      confirm({
        title: "删除这个项目？",
        description: "项目里的所有版本和图片都会删除，无法恢复。",
        onConfirm: () => {
          setSelection(null);
          void removeConversation(id);
        },
      }),
    [confirm, removeConversation],
  );

  const confirmClearAll = useCallback(
    () =>
      confirm({
        title: "清空全部项目？",
        description: "本浏览器里保存的所有项目和图片都会删除，无法恢复。",
        onConfirm: () => {
          setSelection(null);
          void clearAll();
        },
      }),
    [clearAll, confirm],
  );

  const openFromGallery = useCallback(
    (conversation: ImageConversation, source: ImageTurn, index: number) => {
      openProject(conversation.id);
      setSelection({ turnId: source.id, index });
    },
    [openProject],
  );

  const applyStarter = (starter: Starter) => {
    patch({ prompt: starter.prompt, ratio: starter.ratio });
    focusPrompt();
  };

  // 方向键：左右换图，上下换版本。焦点在输入框、滑块、单选组或弹层里时不接管
  useEffect(() => {
    if (view !== "create" || !turn) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      const focused = document.activeElement;
      const isInside = focused === document.body || rootRef.current?.contains(focused);
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        !isInside ||
        focused?.closest("input, textarea, [role=slider], [role=radiogroup], [role=combobox]")
      ) {
        return;
      }
      const horizontal = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      const vertical = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
      if (horizontal && imageCount > 1) {
        event.preventDefault();
        const from = imageIndex ?? (horizontal > 0 ? -1 : imageCount);
        selectImage(turn, Math.min(imageCount - 1, Math.max(0, from + horizontal)));
      } else if (vertical && turns[version - 1 + vertical]) {
        event.preventDefault();
        selectImage(turns[version - 1 + vertical], null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [imageCount, imageIndex, selectImage, turn, turns, version, view]);

  const composerProps = {
    controller,
    nextVersion: turns.length + 1,
    quota,
    textareaRef,
    onPickFiles: pickFiles,
    onPreviewReference: (index: number) =>
      setLightbox({
        images: draft.references.map((image, i) => ({ id: `reference-${i}`, src: image.dataUrl })),
        index,
      }),
    onSubmit: handleSubmit,
  };

  return (
    <div
      ref={rootRef}
      className="relative flex h-full min-h-0 w-full flex-1 gap-4"
      onDragEnter={(event) => {
        if (hasFiles(event)) {
          event.preventDefault();
          setIsDragging(true);
        }
      }}
      onDragOver={(event) => {
        if (hasFiles(event)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
          setIsDragging(false);
        }
      }}
      onDrop={(event) => {
        if (hasFiles(event)) {
          event.preventDefault();
          setIsDragging(false);
          void addFiles(event.dataTransfer.files);
          focusPrompt();
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(event) => {
          void addFiles(Array.from(event.target.files ?? []));
          // 清空后才能再次选择同一个文件
          event.target.value = "";
          focusPrompt();
        }}
      />

      {isWide ? <ComposerPanel {...composerProps} /> : null}

      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex shrink-0 items-center gap-2">
          <ProjectSwitcher
            conversations={workspace.conversations}
            selected={selected}
            isLoading={workspace.isLoading}
            onSelect={openProject}
            onRename={workspace.rename}
            onRemove={confirmRemoveProject}
            onClearAll={confirmClearAll}
          />
          <Button variant="ghost" className="px-2.5" aria-label="新建项目" onClick={startProject}>
            <Plus />
            <span className="hidden sm:inline">新建</span>
          </Button>
          <div className="ml-auto flex shrink-0 items-center gap-3">
            {workspace.pendingImageCount > 0 ? (
              <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                <MorphLoader variant="dots" size={14} tone={false} decorative />
                <span className="hidden sm:inline">正在生成</span> {workspace.pendingImageCount} 张
              </span>
            ) : null}
            <SegmentedControl
              aria-label="视图"
              value={view}
              onValueChange={setView}
              options={[
                { value: "create", label: "创作" },
                { value: "gallery", label: "图库" },
              ]}
            />
          </div>
        </div>

        <section aria-label={view === "create" ? "创作" : "图库"} className="surface min-h-0 flex-1 overflow-hidden rounded-2xl">
          {view === "gallery" ? (
            <Gallery
              conversations={workspace.conversations}
              current={selected}
              rowHeight={isWide ? 200 : 130}
              onOpen={openFromGallery}
              onEdit={actions.editImage}
              onDownload={actions.downloadImage}
            />
          ) : workspace.isLoading ? (
            <div className="grid h-full place-items-center">
              <MorphLoader variant="ring" size={24} tone={false} />
            </div>
          ) : turn ? (
            <div className={isWide ? "flex h-full min-h-0" : "flex h-full min-h-0 flex-col"}>
              <div className="min-h-0 min-w-0 flex-1">
                <Stage turn={turn} version={version} index={imageIndex} actions={actions} />
              </div>
              <VersionRail
                turns={turns}
                selectedTurnId={turn.id}
                selectedIndex={imageIndex}
                vertical={isWide}
                onSelect={selectImage}
              />
            </div>
          ) : (
            <EmptyStage
              aspect={resolved.aspect}
              dimensions={resolved.dimensions}
              onStart={applyStarter}
              onPickFiles={pickFiles}
            />
          )}
        </section>

        {!isWide && view === "create" ? <ComposerBar {...composerProps} /> : null}
      </div>

      {isDragging ? (
        <div className="pointer-events-none absolute inset-0 z-30 grid place-items-center rounded-2xl border-2 border-dashed border-primary bg-background/80">
          <p className="flex items-center gap-2 text-base font-medium text-primary">
            <ImagePlus className="size-5" />
            松开即可添加为参考图
          </p>
        </div>
      ) : null}

      <ImageLightbox
        images={lightbox?.images ?? []}
        currentIndex={lightbox?.index ?? 0}
        open={lightbox !== null}
        onOpenChange={(open) => {
          if (!open) setLightbox(null);
        }}
        onIndexChange={(index) => setLightbox((current) => (current ? { ...current, index } : current))}
      />

      <Dialog open={isConfirming} onOpenChange={setIsConfirming}>
        <DialogContent showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{confirmation?.title}</DialogTitle>
            <DialogDescription className="leading-6">{confirmation?.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setIsConfirming(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                confirmation?.onConfirm();
                setIsConfirming(false);
              }}
            >
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function ImagePage() {
  const { isCheckingAuth, session } = useAuthGuard();

  if (isCheckingAuth || !session) {
    return <PageLoader />;
  }

  return <ImageStudio isAdmin={session.role === "admin"} />;
}
