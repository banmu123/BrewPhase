/**
 * 界面入口的可见性开关。**只管显示，不是授权判据**。
 *
 * 三个概念务必分清（不要混成一个状态）：
 *
 * 1. feature visibility（本文件）：设置页 / 导航里的入口显不显示；
 * 2. Remote Access enabled（主进程 `state.json`）：是否允许建立远程连接。
 *    关闭即零出站——这是主进程的 Kill Switch（`accessEnabled()`），与
 *    本文件无关，入口隐藏与否都不影响它的判定；
 * 3. Cloud Grant：AI 客户端在云端的授权。与入口显示无关，关掉
 *    Remote Access **不会**撤销 Cloud Grant。
 *
 * 这些功能的**代码与测试都是完整的**（Remote MCP：R5-R3.4；Cloud Account：
 * test 分支已集成），只是产品节奏上先收起来。屏蔽的只是界面入口：
 *
 * - Remote Access 隐藏时，**已开启**的用户仍会在设置页看到安全面板
 *   （状态 + 关闭入口，见 `RemoteAccessEntry`）——不会因为入口隐藏而
 *   关不掉已开启的远程访问；
 * - Cloud Account 隐藏时导航里没有入口，已登录的会话不受影响。
 *
 * 放开时把对应常量改回 `true` 即可；不要直接删除区块代码。
 */
export const REMOTE_ACCESS_VISIBLE = false
export const CLOUD_ACCOUNT_VISIBLE = false
