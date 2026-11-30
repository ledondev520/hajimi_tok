/**
 * Input: vitest、node:fs/os/path/url，以及 scripts/{remote-setup,remote-push,peer-push,statusline-bridge,compact-reminder-hook}.mjs 导出纯函数。
 * Output: 验证远程部署密钥 YAML 转义、SSH 主机与目录安全引号、plist XML 转义、POLL_MS/PEER 参数有限数校验、增量补丁删除字段置 null、副机 env 键保留与 Hook 包装命令防覆盖。
 * Pos: 脚本与 CLI 安全加固回归测试套件（tests/scriptsHardening.test.ts）。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scripts/remote-setup.mjs hardening", () => {
  it("strips matching quotes in loadEnv, formats YAML env vars safely, guards SSH args, and escapes plist XML", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/remote-setup.mjs")).href)) as {
      loadEnv: (filePath: string) => Record<string, string>;
      formatGcloudEnvVarsYaml: (entries: Record<string, string>) => string;
      shellSingleQuote: (val: string) => string;
      parseVpsSshTarget: (target: string) => { hostSpec: string; remoteDir: string };
      buildPusherPlistXml: (opts: {
        label: string;
        execPath: string;
        pushScript: string;
        homeDir: string;
        envPath: string;
        outLog: string;
        errLog: string;
      }) => string;
    };

    const dir = mkTmp("mitok-setup-hardening-");
    const envFile = path.join(dir, "remote-deploy.env");
    fs.writeFileSync(
      envFile,
      [
        "# comment",
        'VIEW_PASSWORD="p@ss,with:colon\'quote"',
        "PUSH_TOKEN='single-quoted'",
        "PLAIN=abc",
      ].join("\n"),
      "utf8"
    );
    expect(mod.loadEnv(envFile)).toEqual({
      VIEW_PASSWORD: "p@ss,with:colon'quote",
      PUSH_TOKEN: "single-quoted",
      PLAIN: "abc",
    });

    const complexPwd = 'a,b:c"d\'e\\f #g';
    const yaml = mod.formatGcloudEnvVarsYaml({
      VIEW_PASSWORD: complexPwd,
      GCS_BUCKET: "my-bucket",
    });
    const pwdLine = yaml.split("\n").find((l) => l.startsWith("VIEW_PASSWORD:"))!;
    expect(JSON.parse(pwdLine.slice("VIEW_PASSWORD: ".length))).toBe(complexPwd);

    expect(mod.shellSingleQuote("/opt/a'b c/$HOME")).toBe("'/opt/a'\\''b c/$HOME'");
    expect(mod.parseVpsSshTarget("root@1.2.3.4:/opt/mitok board")).toEqual({
      hostSpec: "root@1.2.3.4",
      remoteDir: "/opt/mitok board",
    });
    expect(() => mod.parseVpsSshTarget("-oProxyCommand=evil:/opt/mitok")).toThrow(/禁止以 - 开头/);

    const plist = mod.buildPusherPlistXml({
      label: "com.mitok.test&1",
      execPath: "/opt/R&D/bin/node",
      pushScript: "/Users/a'b/scripts/remote-push.mjs",
      homeDir: "/Users/<home>",
      envPath: "/Users/a\"b/.config/mitok/remote-pusher.env",
      outLog: "/tmp/out&1.log",
      errLog: "/tmp/err<2>.log",
    });
    expect(plist).toContain("<string>com.mitok.test&amp;1</string>");
    expect(plist).toContain("<string>/opt/R&amp;D/bin/node</string>");
    expect(plist).toContain("<string>/Users/a&apos;b/scripts/remote-push.mjs</string>");
    expect(plist).toContain("<string>/Users/&lt;home&gt;</string>");
    expect(plist).toContain("<string>/Users/a&quot;b/.config/mitok/remote-pusher.env</string>");
  });
});

describe("scripts/remote-push.mjs hardening", () => {
  it("guards POLL_MS against NaN/invalid strings and emits null for deleted fields in buildViewDelta", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/remote-push.mjs")).href)) as {
      parseFiniteInt: (raw: unknown, fallback: number, min?: number) => number;
      buildViewDelta: (
        prev: Record<string, unknown> | null,
        next: Record<string, unknown>
      ) => { fields?: Record<string, unknown> } | null;
    };

    expect(mod.parseFiniteInt("60s", 60_000, 15_000)).toBe(60_000);
    expect(mod.parseFiniteInt("", 60_000, 15_000)).toBe(60_000);
    expect(mod.parseFiniteInt("5000", 60_000, 15_000)).toBe(15_000);
    expect(mod.parseFiniteInt("30000", 60_000, 15_000)).toBe(30_000);

    const prevView = {
      totals: { totalTokens: 100 },
      liveQuota: { "pool:gemini": { remainingPct: 80 } },
      callTimeline: [],
      conversations: [],
    };
    const nextView = {
      totals: { totalTokens: 100 },
      callTimeline: [],
      conversations: [],
    };
    const delta = mod.buildViewDelta(prevView, nextView);
    expect(delta?.fields).toEqual({ liveQuota: null });
    expect(JSON.parse(JSON.stringify(delta))).toEqual({ fields: { liveQuota: null } });
  });
});

describe("scripts/peer-push.mjs hardening", () => {
  it("validates finite ints, preserves PEER_TARGET_SOURCE, emits null on cleared quotas, and escapes plist XML", async () => {
    const mod = (await import(pathToFileURL(path.resolve("scripts/peer-push.mjs")).href)) as {
      parseFiniteInt: (raw: unknown, fallback: number, min?: number) => number;
      buildPeerEnvEntries: (
        existing: Record<string, string>,
        resolved: {
          remoteUrl: string;
          pushToken: string;
          peerId: string;
          peerLabel: string;
          anonymize: string;
          maxDays: number | string;
          intervalSec: number | string;
        }
      ) => Record<string, string>;
      buildStateIndex: (
        remoteUrl: string,
        payload: Record<string, unknown>,
        cfgMeta: Record<string, unknown>
      ) => { accounts: Record<string, Record<string, unknown>> };
      buildPeerAccountDelta: (
        prevAccounts: Record<string, Record<string, unknown>> | undefined,
        nextPayloadAccounts: Array<Record<string, unknown>>,
        nextStateAccounts: Record<string, Record<string, unknown>>
      ) => { accountPatches: Array<Record<string, unknown>> };
      buildPeerPlistXml: (opts: {
        label: string;
        execPath: string;
        tsxBin: string;
        scriptPath: string;
        repoRoot: string;
        homeDir: string;
        pathEnv: string;
        envPath: string;
        intervalSec: number | string;
        outLog: string;
        errLog: string;
      }) => string;
    };

    expect(mod.parseFiniteInt("14d", 14, 7)).toBe(14);
    expect(mod.parseFiniteInt("2", 14, 7)).toBe(7);
    expect(mod.parseFiniteInt("bad", 180, 60)).toBe(180);
    expect(mod.parseFiniteInt("10", 180, 60)).toBe(60);

    const envEntries = mod.buildPeerEnvEntries(
      { PEER_TARGET_SOURCE: "t3:work", CUSTOM_KEY: "keep-me" },
      {
        remoteUrl: "https://board.example.com/",
        pushToken: "tok",
        peerId: "office-mac",
        peerLabel: "Office",
        anonymize: "1",
        maxDays: "bad",
        intervalSec: "bad",
      }
    );
    expect(envEntries.PEER_TARGET_SOURCE).toBe("t3:work");
    expect(envEntries.CUSTOM_KEY).toBe("keep-me");
    expect(envEntries.PEER_MAX_DAYS).toBe("14");
    expect(envEntries.PEER_INTERVAL_SEC).toBe("180");

    const prevPayload = {
      peerId: "office-mac",
      label: "Office",
      revision: "r1",
      accounts: [
        {
          sourceId: "default",
          label: "Default",
          weeklyQuota: { gemini: { remainingPct: 70, source: "live" } },
          liveQuota: { "pool:gemini": { remainingPct: 70 } },
          conversations: [],
        },
      ],
    };
    const nextPayload = {
      peerId: "office-mac",
      label: "Office",
      revision: "r2",
      accounts: [
        {
          sourceId: "default",
          label: "Default",
          conversations: [],
        },
      ],
    };
    const prevState = mod.buildStateIndex("https://board.example.com", prevPayload, { anonymize: true, maxDays: 14 });
    const nextState = mod.buildStateIndex("https://board.example.com", nextPayload, { anonymize: true, maxDays: 14 });
    const delta = mod.buildPeerAccountDelta(prevState.accounts, nextPayload.accounts, nextState.accounts);
    expect(delta.accountPatches).toHaveLength(1);
    expect(delta.accountPatches[0].weeklyQuota).toBeNull();
    expect(delta.accountPatches[0].liveQuota).toBeNull();

    const plist = mod.buildPeerPlistXml({
      label: "com.mitok.peer&1",
      execPath: "/opt/node&22/bin/node",
      tsxBin: "/Users/a'b/node_modules/.bin/tsx",
      scriptPath: "/Users/a'b/scripts/peer-push.mjs",
      repoRoot: "/Users/a'b/repo",
      homeDir: "/Users/<me>",
      pathEnv: "/opt/bin:/usr/bin",
      envPath: "/Users/a'b/.config/mitok/peer-pusher.env",
      intervalSec: "NaN",
      outLog: "/tmp/out.log",
      errLog: "/tmp/err.log",
    });
    expect(plist).toContain("<string>com.mitok.peer&amp;1</string>");
    expect(plist).toContain("<string>/Users/a&apos;b/scripts/peer-push.mjs</string>");
    expect(plist).toContain("<key>NODE_OPTIONS</key>\n    <string>--no-warnings</string>");
    expect(plist).toContain("<integer>180</integer>");
    expect(plist).not.toContain("NaN");
  });
});

describe("Hook ownership hardening (statusline-bridge & compact-reminder-hook)", () => {
  it("protects custom wrapper commands while allowing bare Node path upgrades", async () => {
    const bridge = (await import(pathToFileURL(path.resolve("scripts/statusline-bridge.mjs")).href)) as {
      installAgyStatuslineHook: (opts: { agyDir: string; settingsPath: string; expectedCmd?: string }) => {
        installed: boolean;
      };
    };
    const compact = (await import(pathToFileURL(path.resolve("scripts/compact-reminder-hook.mjs")).href)) as {
      HOOK_KEY: string;
      installCompactReminderHook: (opts: { hooksPath: string; expectedCmd?: string }) => { installed: boolean };
    };

    const dir = mkTmp("mitok-hook-own-");
    const settingsPath = path.join(dir, "settings.json");

    // statusline-bridge: bare stale Node path IS upgraded cleanly
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        statusLine: {
          type: "command",
          command: '"/opt/homebrew/Cellar/node/22.12.0/bin/node" "/old/repo/scripts/statusline-bridge.mjs"',
          enabled: true,
          stack_with_default: true,
        },
      }),
      "utf8"
    );
    expect(bridge.installAgyStatuslineHook({ agyDir: dir, settingsPath, expectedCmd: '"/new/node" "/new/scripts/statusline-bridge.mjs"' }).installed).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8")).statusLine.command).toBe('"/new/node" "/new/scripts/statusline-bridge.mjs"');

    // statusline-bridge: custom wrapper with shell metacharacters is NOT clobbered
    for (const wrapper of [
      "my-wrap && node /repo/scripts/statusline-bridge.mjs",
      "node /repo/scripts/statusline-bridge.mjs || true",
      "echo hi; node /repo/scripts/statusline-bridge.mjs",
      "node /repo/scripts/statusline-bridge.mjs | tee /tmp/x",
      "$(which node) /repo/scripts/statusline-bridge.mjs",
      "env FOO=1 node /repo/scripts/statusline-bridge.mjs",
    ]) {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ statusLine: { type: "command", command: wrapper, enabled: true } }),
        "utf8"
      );
      expect(bridge.installAgyStatuslineHook({ agyDir: dir, settingsPath }).installed).toBe(false);
    }

    // compact-reminder-hook: custom wrapper with shell metacharacters is NOT clobbered
    const hooksPath = path.join(dir, "hooks.json");
    for (const wrapper of [
      "my-wrap && node /repo/scripts/compact-reminder-hook.mjs",
      "node /repo/scripts/compact-reminder-hook.mjs || true",
      "foo; node /repo/scripts/compact-reminder-hook.mjs",
      "node /repo/scripts/compact-reminder-hook.mjs | logger",
    ]) {
      fs.writeFileSync(
        hooksPath,
        JSON.stringify({
          [compact.HOOK_KEY]: {
            enabled: true,
            PreInvocation: [{ type: "command", command: wrapper, timeout: 5 }],
          },
        }),
        "utf8"
      );
      expect(compact.installCompactReminderHook({ hooksPath }).installed).toBe(false);
    }

    // compact-reminder-hook: bare stale Node path IS upgraded cleanly
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        [compact.HOOK_KEY]: {
          enabled: true,
          PreInvocation: [{ type: "command", command: '"/old/node" "/old/scripts/compact-reminder-hook.mjs"', timeout: 5 }],
        },
      }),
      "utf8"
    );
    expect(compact.installCompactReminderHook({ hooksPath, expectedCmd: '"/new/node" "/new/scripts/compact-reminder-hook.mjs"' }).installed).toBe(true);
  });
});
