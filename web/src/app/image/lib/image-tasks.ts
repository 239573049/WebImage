import type { ImageTask } from "@/lib/api";
import type { ImageConversation, ImageTurn, StoredImage } from "@/store/image-conversations";

/** 会话与后端任务之间的状态换算。全部是纯函数，持久化和请求由 use-image-workspace 负责。 */

export function createId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function buildConversationTitle(prompt: string) {
  const trimmed = prompt.trim();
  return trimmed.length <= 16 ? trimmed : `${trimmed.slice(0, 16)}…`;
}

export function sortConversations(conversations: ImageConversation[]) {
  return [...conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function createLoadingImages(turnId: string, count: number): StoredImage[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `${turnId}-${index}`;
    return { id, taskId: id, status: "loading" as const };
  });
}

export function hasImageData(image: StoredImage) {
  return Boolean(image.b64_json || image.url);
}

export function isFinishedImage(image: StoredImage) {
  return image.status === "success" && hasImageData(image);
}

/** 后端已经建好上游会话、只是等待超时：可以续等，不必重新生成 */
export function isTimeoutError(image: StoredImage) {
  return image.status === "error" && Boolean(image.taskId) && Boolean(image.error?.includes("超时"));
}

export function isTurnPending(turn: ImageTurn) {
  return (
    !turn.resultsDeleted &&
    (turn.status === "queued" || turn.status === "generating") &&
    turn.images.some((image) => image.status === "loading")
  );
}

export function deriveTurnStatus(turn: ImageTurn): Pick<ImageTurn, "status" | "error"> {
  if (turn.images.some((image) => image.status === "loading")) {
    const hasRunning = turn.images.some((image) => image.taskStatus === "running");
    return { status: !hasRunning && turn.status === "queued" ? "queued" : "generating", error: undefined };
  }
  const failed = turn.images.filter((image) => image.status === "error").length;
  return failed > 0
    ? { status: "error", error: `其中 ${failed} 张未成功生成` }
    : { status: "success", error: undefined };
}

export function withImages(turn: ImageTurn, images: StoredImage[]): ImageTurn {
  const next = { ...turn, images };
  return { ...next, ...deriveTurnStatus(next) };
}

export function applyTaskToImage(image: StoredImage, task: ImageTask): StoredImage {
  const settled = { ...image, taskId: task.id, taskStatus: undefined, progress: undefined };
  if (task.status === "success") {
    const first = task.data?.[0];
    if (!first?.b64_json && !first?.url) {
      return { ...settled, status: "error", error: "未返回图片数据" };
    }
    return {
      ...settled,
      status: "success",
      b64_json: first.b64_json,
      url: first.url,
      revised_prompt: first.revised_prompt,
      error: undefined,
      durationMs: task.duration_ms,
    };
  }
  if (task.status === "error") {
    return { ...settled, status: "error", error: task.error || "生成失败", durationMs: task.duration_ms };
  }

  const isRunning = task.status === "running";
  // 耗时只用后端返回的值，保证计时从真正开始生成算起
  const elapsedSecs = isRunning && typeof task.elapsed_secs === "number" ? task.elapsed_secs : undefined;
  return {
    ...image,
    taskId: task.id,
    status: "loading",
    taskStatus: task.status,
    progress: task.progress || image.progress,
    error: undefined,
    startTime: isRunning ? image.startTime || Date.now() : image.startTime,
    elapsedSecs,
    elapsedUpdatedAt: elapsedSecs != null ? Date.now() : undefined,
  };
}

/** 把任务结果写进会话；没有任何图片命中时原样返回同一个对象 */
export function applyTasksToConversation(
  conversation: ImageConversation,
  tasks: ReadonlyMap<string, ImageTask>,
  shouldApply: (image: StoredImage) => boolean = () => true,
): ImageConversation {
  let changed = false;
  const turns = conversation.turns.map((turn) => {
    if (turn.resultsDeleted) {
      return turn;
    }
    let turnChanged = false;
    const images = turn.images.map((image) => {
      const task = tasks.get(image.taskId || image.id);
      if (!task || !shouldApply(image)) {
        return image;
      }
      turnChanged = true;
      return applyTaskToImage(image, task);
    });
    if (!turnChanged) {
      return turn;
    }
    changed = true;
    return withImages(turn, images);
  });
  return changed ? { ...conversation, turns, updatedAt: new Date().toISOString() } : conversation;
}

/** 刷新页面后：没有任务 ID 的加载中图片无法找回，标记为失败；其余状态不一致的版本重新推导 */
export function recoverConversation(conversation: ImageConversation): ImageConversation {
  let changed = false;
  const turns = conversation.turns.map((turn) => {
    const isLost = (image: StoredImage) => image.status === "loading" && !image.taskId;
    const isUnsettled = turn.status === "queued" || turn.status === "generating";
    const isIdle = isUnsettled && !turn.images.some((image) => image.status === "loading");
    if (!turn.images.some(isLost) && !isIdle) {
      return turn;
    }
    changed = true;
    return withImages(
      turn,
      turn.images.map((image) =>
        isLost(image) ? { ...image, status: "error" as const, error: "页面刷新或任务中断，未找到可恢复的任务 ID" } : image,
      ),
    );
  });
  return changed ? { ...conversation, turns, updatedAt: new Date().toISOString() } : conversation;
}

const PROGRESS_STAGES: Record<string, { label: string; fraction: number }> = {
  getting_account: { label: "确认可用账号", fraction: 0.12 },
  uploading: { label: "上传参考图", fraction: 0.24 },
  bootstrapping: { label: "预热首页", fraction: 0.36 },
  getting_token: { label: "获取 token", fraction: 0.48 },
  preparing_conversation: { label: "准备会话", fraction: 0.6 },
  starting_generation: { label: "启动生成", fraction: 0.72 },
  generating: { label: "生成中", fraction: 0.84 },
  receiving_image: { label: "接收图片", fraction: 0.94 },
};

export function describeProgress(turn: ImageTurn, image: StoredImage) {
  const queued = (image.taskStatus || (turn.status === "queued" ? "queued" : "running")) === "queued";
  const stage = image.progress ? PROGRESS_STAGES[image.progress] : undefined;
  return {
    queued,
    label: queued ? "排队中" : (stage?.label ?? "生成中"),
    fraction: queued ? undefined : stage?.fraction,
  };
}
