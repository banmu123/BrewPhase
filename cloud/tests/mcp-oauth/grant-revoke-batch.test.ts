import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { REMOTE_GRANT_ACK_TIMEOUT_MS } from "../../src/link/schemas.js";
import { mcpDevices, mcpGrants } from "../../src/db/schema.js";
import { resetRateLimiter } from "../../src/security/rate-limit.js";
import { createLinkHarness, type LinkHarness } from "../helpers/link-server.js";
import {
  grantAck,
  goOnline,
  seedDevice,
  seedGrant,
  seedUser,
  waitUntil,
  type DeviceKeys,
  type OnlineDevice,
} from "../helpers/forward.js";
import {
  MAX_CONCURRENT_REVOKE_NOTIFY,
  revokeGrantsFromOnlineDevices,
} from "../../src/mcp-oauth/grant-sync.js";
import { revokeMcpGrantAndSessions } from "../../src/mcp-oauth/sessions.js";

/**
 * 批量撤销通知的调度语义（Phase 3.1.1）。
 *
 * ## 这一组用**真** WSS + 真** PostgreSQL**
 *
 * 被测的是 `revokeGrantsFromOnlineDevices` 的调度模型：按 deviceId 分组、
 * 组内串行、组间有界并发（`MAX_CONCURRENT_REVOKE_NOTIFY`）。mock 掉
 * `revokeGrant` 证明不了「A 设备卡住不拖 B 设备」——那必须让一台真设备
 * 不回 ack，再看另一台的帧是否照常到达。
 *
 * ## 判别性时序（每条用例都在回答一个调度问题）
 *
 * | 用例 | 判别点 |
 * |---|---|
 * | A 双设备并发 | 两台都在**任何 ack 之前**收到帧（串行实现会卡死在第一台） |
 * | B 超时不外溢 | A 不回 ack，B 的帧照常到达；sweep 超时只影响 A |
 * | C 同设备串行 | 第一帧未 ack 时第二帧**不许**出现；epoch 严格递增 |
 * | D 混合隔离 | 离线 / 拒绝 / 正常三态互不影响，syncLag 只落在拒绝方 |
 * | E 并发上限 | 10 台设备 0 ack 时恰好 `MAX` 台收到帧（既非 1 也非 10） |
 *
 * ## 测试侧固定顺序
 *
 * `batching = revokeGrantsFromOnlineDevices(...)` **先启动**，测试读到
 * revoke 帧后再回 ack，最后 `await batching`。反过来会死锁：harness 的
 * sweep 是关闭的，ack 超时永远不会自触发。
 */

let h: LinkHarness;
/** 本用例打开过的全部在线设备——afterEach 必须全部关掉。 */
let opened: OnlineDevice[] = [];
/** 未处理 rejection 的收集器（用例 E 断言「无泄漏」）。 */
let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

interface SeededDevice {
  userId: string;
  deviceId: string;
  deviceToken: string;
  keys: DeviceKeys;
}

beforeEach(async () => {
  resetRateLimiter();
  h = await createLinkHarness();
  opened = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  process.off("unhandledRejection", onUnhandled);
  for (const device of opened) device.close();
  opened = [];
  await h.close();
});

/** 造一个「用户 + 设备」（不联网）。 */
async function seedSubject(name: string): Promise<SeededDevice> {
  const userId = await seedUser(h, name);
  const device = await seedDevice(h, userId);
  return { userId, ...device };
}

/** 上线并登记到清理列表。 */
async function online(subject: SeededDevice): Promise<OnlineDevice> {
  const device = await goOnline(h, {
    deviceId: subject.deviceId,
    deviceToken: subject.deviceToken,
    keys: subject.keys,
  });
  opened.push(device);
  return device;
}

/** 直接撤销数据库（模拟「撤销事务已提交」）。 */
async function revokeInDb(grantId: string, userId: string): Promise<void> {
  const outcome = await revokeMcpGrantAndSessions(
    { db: h.ctx.db.db, pepper: "batch-test-pepper" },
    { grantId, userId, reason: "user_revoke" },
  );
  expect(outcome.ok).toBe(true);
}

function grantUpdates(device: OnlineDevice): Array<Record<string, unknown>> {
  return device.frames.filter((frame) => frame.type === "grant_update");
}

describe("跨设备并发调度", () => {
  it("A：两台设备都在任何 ack 之前收到 revoke 帧（不串行等待）", async () => {
    const a = await seedSubject("batch-a");
    const grantA = await seedGrant(h, a.userId, { clientId: "chatgpt" });
    const devA = await online(a);
    await revokeInDb(grantA, a.userId);

    const b = await seedSubject("batch-b");
    const grantB = await seedGrant(h, b.userId, { clientId: "claude" });
    const devB = await online(b);
    await revokeInDb(grantB, b.userId);

    // 批量先启动；**两帧都到手之后**才回任何 ack——串行实现在这里会
    // 永远等不到第二帧（5s 超时），并发实现两帧同时在途。
    const batching = revokeGrantsFromOnlineDevices(
      h.ctx,
      [
        { grantId: grantA, userId: a.userId },
        { grantId: grantB, userId: b.userId },
      ],
      "client_id_mismatch",
    );
    const [frameA, frameB] = await Promise.all([
      devA.next((f) => f.type === "grant_update"),
      devB.next((f) => f.type === "grant_update"),
    ]);
    devA.send(grantAck(frameA.grant_epoch as number, true));
    devB.send(grantAck(frameB.grant_epoch as number, true));

    const entries = await batching;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ grantId: grantA, result: { status: "revoked", deviceId: a.deviceId } });
    expect(entries[1]).toMatchObject({ grantId: grantB, result: { status: "revoked", deviceId: b.deviceId } });
    expect(h.link.inspectForwarder().connections.every((c) => c.syncLag === false)).toBe(true);
  });

  it("B：A 设备不回 ack（超时）不阻塞 B 设备收到撤销", async () => {
    const a = await seedSubject("batch-slow-a");
    const grantA = await seedGrant(h, a.userId, { clientId: "chatgpt" });
    const devA = await online(a);
    await revokeInDb(grantA, a.userId);

    const b = await seedSubject("batch-fast-b");
    const grantB = await seedGrant(h, b.userId, { clientId: "claude" });
    const devB = await online(b);
    await revokeInDb(grantB, b.userId);

    // A 排在输入第一位：串行实现必须先等 A 落定（ack / 3s 超时）才轮到 B。
    // 这里 A 永不回 ack，B 的帧仍须在 5s 内到达——这就是「不外溢」的判据。
    const batching = revokeGrantsFromOnlineDevices(
      h.ctx,
      [
        { grantId: grantA, userId: a.userId },
        { grantId: grantB, userId: b.userId },
      ],
      "client_id_mismatch",
    );

    const frameA = await devA.next((f) => f.type === "grant_update");
    // B 在 A 未被 ack 的情况下收到帧 → A 的等待没有外溢到 B。
    const frameB = await devB.next((f) => f.type === "grant_update");
    devB.send(grantAck(frameB.grant_epoch as number, true));
    // ack 走 WSS 异步到达：必须等它被处理（B 的 pendingAck 清空）再推时钟，
    // 否则 sweep 会把尚未处理的 B 一并判成超时——那是测试竞态，不是产品行为。
    await waitUntil(
      () =>
        (h.link
          .inspectForwarder()
          .connections.find((c) => c.userId === b.userId)?.pendingAckEpoch ?? null) === null,
      "B ack processed",
    );

    // 推时钟触发 A 的 ack 超时（不等真实 3 秒）。
    h.link.sweep(performance.now() + REMOTE_GRANT_ACK_TIMEOUT_MS + 1);

    const entries = await batching;
    expect(entries[0]).toMatchObject({
      grantId: grantA,
      result: { status: "failed", reason: "ack_timeout", deviceId: a.deviceId },
    });
    expect(entries[1]).toMatchObject({ grantId: grantB, result: { status: "revoked", deviceId: b.deviceId } });

    // syncLag 是连接级的：只落在超时的 A 上，健康的 B 不受牵连。
    const conns = h.link.inspectForwarder().connections;
    expect(conns.find((c) => c.userId === a.userId)?.syncLag).toBe(true);
    expect(conns.find((c) => c.userId === b.userId)?.syncLag).toBe(false);
    expect(frameA.grant_epoch).toBeTypeOf("number");
  });
});

describe("同设备多条撤销", () => {
  it("C：同设备两帧严格串行（第一帧未 ack 不发第二帧）、epoch 递增、状态正确", async () => {
    const s = await seedSubject("batch-multi");
    const grant1 = await seedGrant(h, s.userId, { clientId: "chatgpt" });
    const grant2 = await seedGrant(h, s.userId, { clientId: "claude" });
    const dev = await online(s);
    await revokeInDb(grant1, s.userId);
    await revokeInDb(grant2, s.userId);

    const batching = revokeGrantsFromOnlineDevices(
      h.ctx,
      [
        { grantId: grant1, userId: s.userId },
        { grantId: grant2, userId: s.userId },
      ],
      "client_id_mismatch",
    );

    const frame1 = await dev.next((f) => f.type === "grant_update");
    // 第一帧未 ack：第二帧不许出现（同设备串行 + 单 pendingAck 槽）。
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(grantUpdates(dev)).toHaveLength(1);

    dev.send(grantAck(frame1.grant_epoch as number, true));
    const frame2 = await dev.next((f) => f.type === "grant_update");
    // epoch 严格递增：ack 不错配，Desktop 不会因 `<= 当前` 丢帧。
    expect(frame2.grant_epoch as number).toBeGreaterThan(frame1.grant_epoch as number);
    dev.send(grantAck(frame2.grant_epoch as number, true));

    const entries = await batching;
    expect(entries[0]).toMatchObject({ grantId: grant1, result: { status: "revoked" } });
    expect(entries[1]).toMatchObject({ grantId: grant2, result: { status: "revoked" } });

    // 数据库侧：设备级 epoch 恰好 +2，两条 grant 均已撤销。
    const deviceRow = await h.ctx.db.db
      .select({ epoch: mcpDevices.grantEpoch })
      .from(mcpDevices)
      .where(eq(mcpDevices.id, s.deviceId));
    expect(deviceRow[0]?.epoch).toBe(2);
    const grantRows = await h.ctx.db.db
      .select({ revokedAt: mcpGrants.revokedAt })
      .from(mcpGrants)
      .where(eq(mcpGrants.id, grant1));
    expect(grantRows[0]?.revokedAt).not.toBeNull();
    expect(h.link.inspectForwarder().connections[0]?.syncLag).toBe(false);
  });
});

describe("混合状态与批量压力", () => {
  it("D：离线 / 拒绝 / 正常三态互相隔离，syncLag 只落在拒绝方", async () => {
    // 离线方：有用户有设备，但从未上线。
    const off = await seedSubject("batch-offline");
    const grantOff = await seedGrant(h, off.userId, { clientId: "chatgpt" });
    await revokeInDb(grantOff, off.userId);

    // 拒绝方。
    const reject = await seedSubject("batch-reject");
    const grantRej = await seedGrant(h, reject.userId, { clientId: "claude" });
    const devRej = await online(reject);
    await revokeInDb(grantRej, reject.userId);

    // 正常方。
    const ok = await seedSubject("batch-ok");
    const grantOk = await seedGrant(h, ok.userId, { clientId: "codex" });
    const devOk = await online(ok);
    await revokeInDb(grantOk, ok.userId);

    const batching = revokeGrantsFromOnlineDevices(
      h.ctx,
      [
        { grantId: grantOff, userId: off.userId },
        { grantId: grantRej, userId: reject.userId },
        { grantId: grantOk, userId: ok.userId },
      ],
      "client_id_mismatch",
    );

    const [frameRej, frameOk] = await Promise.all([
      devRej.next((f) => f.type === "grant_update"),
      devOk.next((f) => f.type === "grant_update"),
    ]);
    devRej.send(grantAck(frameRej.grant_epoch as number, false, "policy_violation"));
    devOk.send(grantAck(frameOk.grant_epoch as number, true));

    const entries = await batching;
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ grantId: grantOff, result: { status: "skipped_offline" } });
    expect(entries[1]).toMatchObject({ grantId: grantRej, result: { status: "failed", reason: "rejected" } });
    expect(entries[2]).toMatchObject({ grantId: grantOk, result: { status: "revoked" } });

    const conns = h.link.inspectForwarder().connections;
    expect(conns.find((c) => c.userId === reject.userId)?.syncLag).toBe(true);
    expect(conns.find((c) => c.userId === ok.userId)?.syncLag).toBe(false);
    // 离线方根本没有连接——不存在「被牵连」的对象。
    expect(conns.find((c) => c.userId === off.userId)).toBeUndefined();
  });

  it(`E：批量压力——并发恰好封顶 MAX=${MAX_CONCURRENT_REVOKE_NOTIFY}，每条都有确定结果，无未处理 rejection`, async () => {
    const total = MAX_CONCURRENT_REVOKE_NOTIFY + 2;
    const subjects: SeededDevice[] = [];
    const grants: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const subject = await seedSubject(`batch-pressure-${i}`);
      grants.push(await seedGrant(h, subject.userId, { clientId: "chatgpt" }));
      await online(subject);
      subjects.push(subject);
    }
    for (let i = 0; i < total; i += 1) {
      await revokeInDb(grants[i] as string, (subjects[i] as SeededDevice).userId);
    }

    const batching = revokeGrantsFromOnlineDevices(
      h.ctx,
      subjects.map((subject, i) => ({ grantId: grants[i] as string, userId: subject.userId })),
      "client_id_mismatch",
    );

    // 恰好 MAX 台收到帧（既非 1=串行，也非 10=无上限 Promise.all）。
    await waitUntil(
      () => subjects.filter((_, i) => grantUpdates(opened[i] as OnlineDevice).length > 0).length === MAX_CONCURRENT_REVOKE_NOTIFY,
      `first ${MAX_CONCURRENT_REVOKE_NOTIFY} frames arrive`,
      5_000,
    );
    // 稳定观察窗：多出的两台在无人 ack 之前不许拿到帧（封顶生效）。
    await new Promise((resolve) => setTimeout(resolve, 150));
    const seen = subjects.filter((_, i) => grantUpdates(opened[i] as OnlineDevice).length > 0).length;
    expect(seen).toBe(MAX_CONCURRENT_REVOKE_NOTIFY);

    // 逐台 ack：先收尾第一波，剩余两台随后拿到帧。
    for (let i = 0; i < total; i += 1) {
      const device = opened[i] as OnlineDevice;
      if (grantUpdates(device).length === 0) {
        const frame = await device.next((f) => f.type === "grant_update");
        device.send(grantAck(frame.grant_epoch as number, true));
      } else {
        const frame = grantUpdates(device)[0] as Record<string, unknown>;
        device.send(grantAck(frame.grant_epoch as number, true));
      }
    }

    const entries = await batching;
    expect(entries).toHaveLength(total);
    for (const entry of entries) {
      expect(entry.result.status).toBe("revoked");
    }
    // 顺序与输入一致（按 index 回填，与调度完成顺序无关）。
    expect(entries.map((entry) => entry.grantId)).toEqual(grants);
    // 批量过程零未处理 rejection（异常全部被 per-grant catch 吸收）。
    expect(unhandled).toEqual([]);
  });
});
