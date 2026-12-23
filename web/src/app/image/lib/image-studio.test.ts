import assert from "node:assert/strict";
import { test } from "node:test";

import type { ImageTask } from "@/lib/api";
import type { ImageConversation, ImageTurn, StoredImage } from "@/store/image-conversations";

import { aspectOf, resolveRequestSize, resolveTier, selectionFromTurn } from "./image-options.ts";
import {
  applyTasksToConversation,
  createLoadingImages,
  isTurnPending,
  recoverConversation,
  withImages,
} from "./image-tasks.ts";
import { fitBox, fitGrid } from "./frame-geometry.ts";

const custom = { customWidth: 800, customHeight: 600 };

function makeTurn(images: StoredImage[], overrides: Partial<ImageTurn> = {}): ImageTurn {
  return {
    id: "t1", prompt: "猫", model: "gpt-image-2", mode: "generate", referenceImages: [], count: images.length,
    size: "1024x1024", ratio: "1:1", tier: "1k", quality: "auto", images,
    createdAt: "2026-01-01T00:00:00.000Z", status: "queued", ...overrides,
  };
}
const makeConversation = (turn: ImageTurn): ImageConversation => ({
  id: "c1", title: "猫", createdAt: turn.createdAt, updatedAt: turn.createdAt, turns: [turn],
});
const makeTask = (id: string, overrides: Partial<ImageTask>): ImageTask => ({
  id, status: "running", mode: "generate", created_at: "", updated_at: "", ...overrides,
});

test("auto 画幅提交 auto，而不是固定的 1024x1024", () => {
  assert.equal(resolveRequestSize({ ratio: "auto", tier: "1k", ...custom }, "gpt-image-2"), "auto");
  assert.equal(resolveRequestSize({ ratio: "custom", tier: "1k", ...custom }, "gpt-image-2"), "800x600");
});

test("清晰度不可用时退到可用的最高一档", () => {
  assert.equal(resolveTier("16:9", "4k", "codex-gpt-image-2"), "4k");
  assert.equal(resolveTier("1:1", "4k", "codex-gpt-image-2"), "2k");
  assert.equal(resolveTier("2:3", "4k", "codex-gpt-image-2"), "1k");
  assert.equal(resolveTier("16:9", "4k", "gpt-image-2"), "1k");
  assert.equal(resolveRequestSize({ ratio: "16:9", tier: "4k", ...custom }, "gpt-image-2"), "1920x1088");
});

test("从历史版本还原画幅：尺寸对不上画幅表时按自定义处理", () => {
  assert.deepEqual(selectionFromTurn({ ratio: "16:9", tier: "2k", size: "2560x1440" }), {
    ratio: "16:9", tier: "2k", customWidth: 2560, customHeight: 1440,
  });
  assert.equal(selectionFromTurn({ ratio: "1:1", tier: "1k", size: "800x600" }).ratio, "custom");
  assert.equal(selectionFromTurn({ ratio: "auto", tier: "auto", size: "1024x1024" }).ratio, "auto");
  assert.equal(selectionFromTurn({ ratio: "2:3", tier: "1k", size: "" }).ratio, "2:3");
});

test("宽高比：画幅名优先，自定义看像素", () => {
  assert.equal(aspectOf("16:9", "1920x1088"), 16 / 9);
  assert.equal(aspectOf("custom", "800x600"), 800 / 600);
  assert.equal(aspectOf("auto", "auto"), 1);
});

test("画框与总览网格始终放得进容器", () => {
  assert.deepEqual(fitBox(2, { width: 400, height: 400 }), { width: 400, height: 200 });
  assert.deepEqual(fitBox(1, { width: 0, height: 100 }), { width: 0, height: 0 });
  const grid = fitGrid(4, 1, { width: 800, height: 600 }, 12, 150);
  assert.equal(grid.columns, 2);
  assert.ok(grid.width * 2 + 12 <= 800 && grid.height * 2 + 12 <= 600);
  const crowded = fitGrid(100, 1, { width: 800, height: 600 }, 12, 150);
  assert.ok(crowded.scrolls && crowded.width >= 150);
  assert.ok(crowded.columns * crowded.width + (crowded.columns - 1) * 12 <= 800);
});

test("任务结果写回会话：全部成功后版本变为完成", () => {
  const conversation = makeConversation(makeTurn(createLoadingImages("t1", 2)));
  assert.ok(isTurnPending(conversation.turns[0]));
  const partial = applyTasksToConversation(conversation, new Map([["t1-0", makeTask("t1-0", { elapsed_secs: 3 })]]));
  assert.equal(partial.turns[0].status, "generating");
  const done = applyTasksToConversation(
    partial,
    new Map(["t1-0", "t1-1"].map((id) => [id, makeTask(id, { status: "success", data: [{ url: `/${id}.png` }] })])),
  );
  assert.equal(done.turns[0].status, "success");
  assert.ok(!isTurnPending(done.turns[0]));
});

test("没有命中的任务时返回同一个对象；成功但没有图片数据算失败", () => {
  const conversation = makeConversation(makeTurn(createLoadingImages("t1", 1)));
  assert.equal(applyTasksToConversation(conversation, new Map()), conversation);
  const empty = applyTasksToConversation(conversation, new Map([["t1-0", makeTask("t1-0", { status: "success", data: [] })]]));
  assert.equal(empty.turns[0].images[0].status, "error");
  assert.equal(empty.turns[0].status, "error");
});

test("刷新恢复：有任务 ID 的保留等待，没有的标记失败", () => {
  const kept = makeConversation(makeTurn(createLoadingImages("t1", 1)));
  assert.equal(recoverConversation(kept), kept);
  const lost = recoverConversation(makeConversation(makeTurn([{ id: "x", status: "loading" }])));
  assert.equal(lost.turns[0].images[0].status, "error");
});

test("重试单张会让已失败的版本重新进入队列", () => {
  const failed = makeTurn([{ id: "a", status: "success", url: "/a.png" }, { id: "b", status: "error" }], { status: "error" });
  const retried = withImages({ ...failed, status: "queued" }, [failed.images[0], ...createLoadingImages("b", 1)]);
  assert.equal(retried.status, "queued");
  assert.ok(isTurnPending(retried));
});
