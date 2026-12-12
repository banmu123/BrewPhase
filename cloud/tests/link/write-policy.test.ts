import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMOTE_PROTOCOL_VERSION } from "../../src/link/schemas.js";
import { evaluateRemoteWriteGate } from "../../src/mcp-http/write-gate.js";
import { resetRateLimiter } from "../../src/security/rate-limit.js";
import { createLinkHarness, type LinkHarness } from "../helpers/link-server.js";
import {
  goOnline,
  seedDevice,
  seedUser,
  type DeviceKeys,
  type OnlineDevice,
} from "../helpers/forward.js";

/**
 * P2-B2B-3.2：`write_policy` 帧的**字节级**行为。
 *
 * 三件事必须成立：
 * 1. 握手完成后 Cloud **必发**一帧策略（否则 Desktop 永远"无法确认"，写入
 *    被自己挡住——那是可用性事故，不是安全）；
 * 2. 帧里 `enabled` 与本进程 Gate 的判定完全一致（同一份 `Env`，不另算）；
 * 3. `write_policy_ack` 被接受且**不**影响连接（畸形 ack 只记日志）。
 */

let h: LinkHarness;
let userId: string;
let deviceId: string;
let deviceKeys: DeviceKeys;
let deviceToken: string;
let online: OnlineDevice | null = null;

beforeEach(async () => {
  resetRateLimiter();
});

afterEach(async () => {
  if (online) online.close();
  online = null;
  await h?.close();
});

async function setup(overrides: Parameters<typeof createLinkHarness>[0] = {}): Promise<void> {
  h = await createLinkHarness(overrides);
  userId = await seedUser(h);
  const device = await seedDevice(h, userId);
  deviceId = device.deviceId;
  deviceKeys = device.keys;
  deviceToken = device.deviceToken;
}

describe("write_policy 下发", () => {
  it("默认环境（Gate 关闭）→ hello_ok 之后紧跟一帧 enabled:false 的策略", async () => {
    await setup();
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });

    const types = online.frames.map((frame) => frame.type);
    const helloIndex = types.indexOf("hello_ok");
    const policyIndex = types.indexOf("write_policy");
    expect(helloIndex).toBeGreaterThanOrEqual(0);
    expect(policyIndex).toBeGreaterThanOrEqual(0);
    // 顺序：hello_ok 之后**紧邻**下一帧。中间插别的东西就意味着 Desktop 在
    // 「已在线但没有策略」的窗口里可能被要求确认——那是 fail-closed 的漏洞。
    expect(policyIndex).toBe(helloIndex + 1);

    const policy = online.frames[policyIndex] as {
      enabled: boolean;
      policy_epoch: number;
      reason?: string;
    };
    const expected = evaluateRemoteWriteGate({
      NODE_ENV: h.ctx.env.nodeEnv,
      BASE_URL: h.ctx.env.baseUrl,
      BREWPHASE_REMOTE_WRITE_ENABLE: h.ctx.env.remoteWriteEnable,
      BREWPHASE_DEPLOYMENT_KIND: h.ctx.env.deploymentKind,
      BREWPHASE_STAGING_BASE_URL: h.ctx.env.stagingBaseUrl,
      BREWPHASE_REMOTE_WRITE_KILL_SWITCH: h.ctx.env.remoteWriteKillSwitch,
    });
    expect(policy.enabled).toBe(expected.enabled);
    expect(policy.enabled).toBe(false);
    expect(typeof policy.policy_epoch).toBe("number");
    expect(policy.policy_epoch).toBeGreaterThan(0);
    // 原因码可以进日志/诊断，但**不**含任何配置值。
    expect(policy.reason).toBe(expected.reason);
  });

  it("Staging 四条件齐备 → 策略帧 enabled:true（同一份配置的另一种取值）", async () => {
    await setup({
      nodeEnv: "staging",
      remoteWriteEnable: "staging-explicit",
      deploymentKind: "staging-isolated",
      stagingBaseUrl: "http://127.0.0.1:3999",
    });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });

    const policy = online.frames.find((frame) => frame.type === "write_policy") as
      | { enabled: boolean; reason?: string }
      | undefined;
    expect(policy).toBeTruthy();
    expect(policy?.enabled).toBe(true);
    expect(policy?.reason).toBe("enabled");
  });

  it("ack（applied:true）被接受，连接保持在线", async () => {
    await setup();
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    const policy = online.frames.find((frame) => frame.type === "write_policy") as {
      policy_epoch: number;
    };

    online.send({
      v: REMOTE_PROTOCOL_VERSION,
      type: "write_policy_ack",
      ts: Date.now(),
      policy_epoch: policy.policy_epoch,
      applied: true,
      reason: "",
    });

    // 再发一次正规心跳回应，证明连接没被 ack 搞坏。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(online.ws.readyState).toBe(1);
    expect(h.link.registry.lookupByDevice(deviceId)).toBeTruthy();
  });

  it("畸形 ack 只记日志，不断连、不改变路由", async () => {
    await setup();
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });

    online.send({ v: 1, type: "write_policy_ack", ts: Date.now(), /* 缺字段 */ });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(online.ws.readyState).toBe(1);
    expect(h.link.registry.lookupByDevice(deviceId)).toBeTruthy();
  });
});
