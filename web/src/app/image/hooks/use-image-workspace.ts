"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { referenceToFile } from "@/app/image/lib/image-assets";
import {
  applyTasksToConversation,
  buildConversationTitle,
  createId,
  createLoadingImages,
  isTurnPending,
  recoverConversation,
  sortConversations,
  withImages,
} from "@/app/image/lib/image-tasks";
import {
  createImageEditTask,
  createImageGenerationTask,
  fetchImageTasks,
  resumeImagePoll,
  type ImageTask,
} from "@/lib/api";
import {
  clearImageConversations,
  deleteImageConversation,
  hasPersistentConversationChanges,
  listImageConversations,
  renameImageConversation,
  saveImageConversation,
  saveImageConversations,
  type ImageConversation,
  type ImageTurn,
  type StoredImage,
} from "@/store/image-conversations";

const ACTIVE_CONVERSATION_STORAGE_KEY = "chatgpt2api:image_active_conversation_id";
const MAX_POLL_FAILURES = 10;

export type TurnRequest = Pick<
  ImageTurn,
  "prompt" | "model" | "referenceImages" | "count" | "size" | "ratio" | "tier" | "quality"
>;

const errorMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);
const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

// 前台 2s 轮询一次，页面隐藏时降到 10s
const pollDelayMs = () => (document.visibilityState === "hidden" ? 10_000 : 2_000);

const toTaskMap = (tasks: ImageTask[]) => new Map(tasks.map((task) => [task.id, task]));

function pickFallbackId(conversations: ImageConversation[]) {
  return (conversations.find((item) => item.turns.some(isTurnPending)) ?? conversations[0])?.id ?? null;
}

function buildTurn(request: TurnRequest): ImageTurn {
  const id = createId();
  return {
    ...request,
    id,
    mode: request.referenceImages.length > 0 ? "edit" : "generate",
    images: createLoadingImages(id, request.count),
    createdAt: new Date().toISOString(),
    status: "queued",
  };
}

/** 读取本地历史，并向后端核对未完成（以及失败但有任务 ID）的图片 */
async function loadConversations() {
  const stored = await listImageConversations();
  const recovered = stored.map(recoverConversation);
  const needsSync = (image: StoredImage) => image.status === "loading" || image.status === "error";
  const taskIds = new Set(
    recovered.flatMap((conversation) =>
      conversation.turns.flatMap((turn) =>
        turn.resultsDeleted ? [] : turn.images.flatMap((image) => (needsSync(image) && image.taskId ? [image.taskId] : [])),
      ),
    ),
  );

  let next = recovered;
  if (taskIds.size > 0) {
    try {
      const tasks = toTaskMap((await fetchImageTasks([...taskIds])).items);
      next = recovered.map((conversation) => {
        const synced = applyTasksToConversation(conversation, tasks, needsSync);
        // 结果没变就保留原对象，否则每次打开页面都会刷新 updatedAt、打乱历史顺序
        return hasPersistentConversationChanges(conversation, synced) ? synced : conversation;
      });
    } catch {
      // 核对失败不影响浏览历史，未完成的图片稍后由轮询继续更新
    }
  }
  // 只写回真正变化的会话
  await saveImageConversations(next.filter((conversation, index) => conversation !== stored[index]));
  return sortConversations(next);
}

/**
 * 生图工作区的数据引擎：本地会话 + 后端任务队列。
 * 同一个会话内的版本按顺序执行，不同会话互不阻塞。
 */
export function useImageWorkspace({ resumeWaitSecs, onSettled }: { resumeWaitSecs: number; onSettled: () => void }) {
  const [conversations, setConversations] = useState<ImageConversation[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [queueVersion, setQueueVersion] = useState(0);

  const conversationsRef = useRef<ImageConversation[]>([]);
  const activeQueuesRef = useRef(new Set<string>());
  // 每次卸载或重新加载都递增：旧的轮询循环据此退出，不会用过期数据覆盖新状态
  const generationRef = useRef(0);

  const commit = useCallback((next: ImageConversation[]) => {
    conversationsRef.current = next;
    setConversations(next);
  }, []);

  const find = (id: string) => conversationsRef.current.find((item) => item.id === id);

  const put = useCallback(
    async (conversation: ImageConversation, persist = true) => {
      commit(sortConversations([conversation, ...conversationsRef.current.filter((item) => item.id !== conversation.id)]));
      if (persist) {
        await saveImageConversation(conversation);
      }
    },
    [commit],
  );

  /** 更新一个会话。会话已被删除时直接忽略，避免轮询把它重新写回来 */
  const update = useCallback(
    async (id: string, updater: (current: ImageConversation) => ImageConversation) => {
      const current = find(id);
      if (!current) {
        return;
      }
      const next = updater(current);
      if (next !== current) {
        // 纯进度变化只更新内存，不落盘
        await put(next, hasPersistentConversationChanges(current, next));
      }
    },
    [put],
  );

  const updateTurn = useCallback(
    (id: string, turnId: string, updater: (turn: ImageTurn) => ImageTurn) =>
      update(id, (current) => ({
        ...current,
        updatedAt: new Date().toISOString(),
        turns: current.turns.map((turn) => (turn.id === turnId ? updater(turn) : turn)),
      })),
    [update],
  );

  const load = useCallback(async () => {
    generationRef.current += 1;
    const generation = generationRef.current;
    activeQueuesRef.current.clear();
    try {
      const items = await loadConversations();
      if (generationRef.current !== generation) {
        return;
      }
      // 加载期间用户可能已经提交了新内容，以内存里的版本为准
      const pendingIds = new Set(conversationsRef.current.map((item) => item.id));
      const merged = sortConversations([
        ...conversationsRef.current,
        ...items.filter((item) => !pendingIds.has(item.id)),
      ]);
      commit(merged);
      const storedId = window.localStorage.getItem(ACTIVE_CONVERSATION_STORAGE_KEY);
      setSelectedId((current) =>
        current && merged.some((item) => item.id === current)
          ? current
          : merged.some((item) => item.id === storedId)
            ? storedId
            : pickFallbackId(merged),
      );
      setIsLoading(false);
    } catch (error) {
      if (generationRef.current === generation) {
        toast.error(errorMessage(error, "读取历史记录失败"));
        setIsLoading(false);
      }
    }
  }, [commit]);

  useEffect(() => {
    const activeQueues = activeQueuesRef.current;
    // 放到微任务里，首帧先画出加载态
    queueMicrotask(() => void load());
    // 从前进 / 后退缓存恢复时，任务状态已经过期，重新同步
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        conversationsRef.current = [];
        void load();
      }
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
      generationRef.current += 1;
      activeQueues.clear();
    };
  }, [load]);

  useEffect(() => {
    if (isLoading) {
      return;
    }
    if (selectedId) {
      window.localStorage.setItem(ACTIVE_CONVERSATION_STORAGE_KEY, selectedId);
    } else {
      window.localStorage.removeItem(ACTIVE_CONVERSATION_STORAGE_KEY);
    }
  }, [isLoading, selectedId]);

  const runQueue = useCallback(
    async (conversationId: string) => {
      const turn = find(conversationId)?.turns.find(isTurnPending);
      if (!turn || activeQueuesRef.current.has(conversationId)) {
        return;
      }
      const generation = generationRef.current;
      const isStale = () => generationRef.current !== generation;
      const pendingImages = () =>
        find(conversationId)
          ?.turns.find((item) => item.id === turn.id)
          ?.images.filter((image) => image.status === "loading") ?? [];
      const apply = (tasks: ImageTask[]) =>
        update(conversationId, (current) =>
          applyTasksToConversation(current, toTaskMap(tasks), (image) => image.status === "loading"),
        );

      activeQueuesRef.current.add(conversationId);
      try {
        const files = turn.referenceImages.map((image, index) => referenceToFile(image, `${turn.id}-${index + 1}.png`));
        if (turn.mode === "edit" && files.length === 0) {
          throw new Error("未找到可用于编辑的参考图");
        }
        // client_task_id 在后端幂等：重复提交只会返回已有任务
        const submit = (images: StoredImage[]) =>
          Promise.all(
            images.map((image) => {
              const taskId = image.taskId || image.id;
              return turn.mode === "edit"
                ? createImageEditTask(taskId, files, turn.prompt, turn.model, turn.size, turn.quality)
                : createImageGenerationTask(taskId, turn.prompt, turn.model, turn.size, turn.quality);
            }),
          );

        const submitted = await submit(pendingImages());
        if (isStale()) return;
        await apply(submitted);

        let failures = 0;
        while (pendingImages().length > 0) {
          await sleep(pollDelayMs());
          if (isStale()) return;
          const waiting = pendingImages();
          if (waiting.length === 0) break;
          try {
            const result = await fetchImageTasks(waiting.map((image) => image.taskId || image.id));
            if (isStale()) return;
            await apply(result.items);
            const missing = new Set(result.missing_ids);
            const lost = pendingImages().filter((image) => missing.has(image.taskId || image.id));
            if (lost.length > 0) {
              const resubmitted = await submit(lost);
              if (isStale()) return;
              await apply(resubmitted);
            }
            failures = 0;
          } catch (error) {
            failures += 1;
            if (failures >= MAX_POLL_FAILURES) throw error;
          }
        }
        onSettled();
      } catch (error) {
        if (isStale()) return;
        const message = errorMessage(error, "生成图片失败");
        await updateTurn(conversationId, turn.id, (current) =>
          withImages(
            current,
            current.images.map((image) =>
              image.status === "loading" ? { ...image, status: "error", taskStatus: undefined, error: message } : image,
            ),
          ),
        );
        toast.error(message);
      } finally {
        if (!isStale()) {
          activeQueuesRef.current.delete(conversationId);
          setQueueVersion((version) => version + 1);
        }
      }
    },
    [onSettled, update, updateTurn],
  );

  useEffect(() => {
    if (isLoading) {
      return;
    }
    for (const conversation of conversations) {
      if (conversation.turns.some(isTurnPending)) {
        void runQueue(conversation.id);
      }
    }
  }, [conversations, isLoading, queueVersion, runQueue]);

  /** 在当前会话追加一个版本；没有选中会话时新建一个 */
  const submit = useCallback(
    async (request: TurnRequest) => {
      const turn = buildTurn(request);
      const target = selectedId ? find(selectedId) : undefined;
      const conversation: ImageConversation = target
        ? { ...target, updatedAt: turn.createdAt, turns: [...target.turns, turn] }
        : {
            id: createId(),
            title: buildConversationTitle(request.prompt),
            createdAt: turn.createdAt,
            updatedAt: turn.createdAt,
            turns: [turn],
          };
      setSelectedId(conversation.id);
      await put(conversation);
    },
    [put, selectedId],
  );

  const retryImage = useCallback(
    (id: string, turnId: string, imageId: string) =>
      updateTurn(id, turnId, (turn) => {
        const nextId = `${turnId}-${createId()}`;
        return withImages(
          { ...turn, status: "queued" },
          turn.images.map((image) =>
            image.id === imageId ? { id: nextId, taskId: nextId, status: "loading" as const } : image,
          ),
        );
      }),
    [updateTurn],
  );

  const resumeImage = useCallback(
    async (id: string, turnId: string, image: StoredImage) => {
      if (!image.taskId) return;
      try {
        await resumeImagePoll(image.taskId, resumeWaitSecs);
        await updateTurn(id, turnId, (turn) =>
          withImages(
            turn,
            turn.images.map((item) =>
              item.id === image.id
                ? { ...item, status: "loading" as const, taskStatus: "running" as const, error: undefined }
                : item,
            ),
          ),
        );
      } catch (error) {
        toast.error(errorMessage(error, "继续等待失败"));
      }
    },
    [resumeWaitSecs, updateTurn],
  );

  const removeConversation = useCallback(
    async (id: string) => {
      const next = conversationsRef.current.filter((item) => item.id !== id);
      commit(next);
      setSelectedId((current) => (current === id ? pickFallbackId(next) : current));
      try {
        await deleteImageConversation(id);
      } catch (error) {
        toast.error(errorMessage(error, "删除项目失败"));
        void load();
      }
    },
    [commit, load],
  );

  const removeTurn = useCallback(
    async (id: string, turnId: string) => {
      const turns = find(id)?.turns.filter((turn) => turn.id !== turnId) ?? [];
      if (turns.length === 0) {
        await removeConversation(id);
        return;
      }
      await update(id, (current) => ({ ...current, turns, updatedAt: new Date().toISOString() }));
    },
    [removeConversation, update],
  );

  /** 从版本里移除部分图片；移空后整个版本一并删除 */
  const removeImages = useCallback(
    async (id: string, turnId: string, shouldRemove: (image: StoredImage) => boolean) => {
      const turn = find(id)?.turns.find((item) => item.id === turnId);
      const images = turn?.images.filter((image) => !shouldRemove(image)) ?? [];
      if (images.length === 0) {
        await removeTurn(id, turnId);
        return;
      }
      await updateTurn(id, turnId, (current) => ({ ...withImages(current, images), count: images.length }));
    },
    [removeTurn, updateTurn],
  );

  const clearAll = useCallback(async () => {
    try {
      await clearImageConversations();
      commit([]);
      setSelectedId(null);
    } catch (error) {
      toast.error(errorMessage(error, "清空历史记录失败"));
    }
  }, [commit]);

  const rename = useCallback(
    async (id: string, title: string) => {
      commit(conversationsRef.current.map((item) => (item.id === id ? { ...item, title } : item)));
      try {
        await renameImageConversation(id, title);
      } catch (error) {
        toast.error(errorMessage(error, "重命名失败"));
      }
    },
    [commit],
  );

  const selected = useMemo(
    () => conversations.find((item) => item.id === selectedId) ?? null,
    [conversations, selectedId],
  );
  const pendingImageCount = useMemo(
    () =>
      conversations.reduce(
        (total, conversation) =>
          total +
          conversation.turns
            .filter(isTurnPending)
            .reduce((sum, turn) => sum + turn.images.filter((image) => image.status === "loading").length, 0),
        0,
      ),
    [conversations],
  );

  return {
    conversations,
    selected,
    isLoading,
    pendingImageCount,
    select: setSelectedId,
    submit,
    retryImage,
    resumeImage,
    removeConversation,
    removeTurn,
    removeImages,
    clearAll,
    rename,
  };
}
