/**
 * MCP 工具结果的**真实包装函数**（P2-B2B-2.1）。
 *
 * 从 `handler.ts` 抽出，供 Cloud 生产注册与 Desktop 侧序列化级测试共用——
 * 测试直接 import 生产函数，不手写客户端预期，也不复制包装逻辑。
 *
 * §6.4 映射：`ok` → text + structuredContent；失败 → `isError: true`
 * （不是 JSON-RPC error）。两者的区别对 AI 客户端至关重要：
 * - `isError:true` = 调用本身失败（参数错、授权错、工具不可用）；
 * - `ok:true + structuredContent.status` = 调用成功、返回的是业务状态
 *   （pending / outcome_unknown），**不能被重试逻辑当成失败**。
 */
export function okResult(data: unknown): {
  content: Array<{ type: 'text'; text: string }>
  structuredContent?: Record<string, unknown>
} {
  const text = JSON.stringify(data)
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    return { content: [{ type: 'text', text }], structuredContent: data as Record<string, unknown> }
  }
  return { content: [{ type: 'text', text }] }
}

export function errorResult(error: { code: string; message: string; retryable: boolean }): {
  content: Array<{ type: 'text'; text: string }>
  isError: true
} {
  return { content: [{ type: 'text', text: JSON.stringify({ error }) }], isError: true }
}
