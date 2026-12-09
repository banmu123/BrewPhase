# R2K9 Inspector 登录（在真实 Terminal 中执行）

沙箱环境无法分配真实 TTY，也无法通过 AppleScript / LaunchServices 启动 Terminal
（-10004 权限违例、-10820 无法启动）。因此这一步必须由账户所有者本人执行。

```bash
sh Desktop/docs/remote-mcp/r2k9/inspector-login.sh
```

脚本会：
1. 使用隔离 HOME `/tmp/r2k9-home`（避开 `~/.mcp-inspector` 里那个删不掉的锁目录）；
2. 以固定版本 `@modelcontextprotocol/inspector@2.18.0` 连接
   `https://api.phase.commitbrew.com/mcp`；
3. 用 CIMD 客户端 `r2k7-inspector` 发起真实 OAuth；
4. 自动打开浏览器授权页，由你在页面点 Approve；
5. 输出 `tools/list` 结果，并把日志写到 `/tmp/r2k9-inspector.log`。

授权完成后，同一 HOME 下的凭据可被后续 CLI 调用复用：

```bash
HOME=/tmp/r2k9-home npx -y @modelcontextprotocol/inspector@2.18.0 --cli \
  https://api.phase.commitbrew.com/mcp --method tools/list --stored-auth-only
```

不要把 `~/.mcp-inspector/storage/oauth.json` 或 `/tmp/r2k9-home` 下的任何文件内容贴到聊天里。
