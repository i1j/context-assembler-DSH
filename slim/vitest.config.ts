import { defineConfig } from 'vitest/config';

/**
 * ca-op-slim 单测配置。
 * 纪律（沿用 ca-v7/test-flaky 约定）：不依赖真实异步时序——4B 调用一律注入可控 fetch，
 * 异步结算用 flushQueue()（微任务 + 一轮 tick）；绝不 sleep 等窗口。
 */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 15000,
  },
});
