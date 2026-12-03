# dumate2api 手动启动说明

> 场景：本机手动启动管理端 / 网关 / 网页凭证网关。
> 适用：macOS，Node ≥18。本文档只讲**手动前台启动**，不含开机自启或常驻守护。

---

## 0. 三个端口的分工

| 端口 | 服务 | 作用 | 其他 agent 是否在用 |
|---|---|---|---|
| `9080` | 主网关 | OpenAI / Anthropic / Google 等协议端点，四通道（搭子、千问办公、TRAE Work、Qoder） | ✅ 是，动它会影响正在编码的工具 |
| `9081` | 管理端 | 网页后台 `#/web-accounts`（签到、抽奖、积分、账号池）、模型表、请求日志 | 否 |
| `9084` | 网页凭证网关 | 网页端账号凭证相关的独立网关 | 视情况 |

管理端地址：`http://127.0.0.1:9081/#/web-accounts`

---

## 1. 启动命令

每个服务占一个终端窗口。**保持窗口开着服务就在；关掉窗口进程就退出**——这是手动启动的正常行为。

### 只启动管理端（最常见）

```bash
cd /Users/zcm/project_doc/internet_projeck_frok/dumate2api777 && node src/admin/server.js
```

看到下面这行就说明起来了：

```
✓ admin listening on http://127.0.0.1:9081
```

### 启动全部三个服务

开三个终端窗口，分别执行：

```bash
# 终端 1：主网关
cd /Users/zcm/project_doc/internet_projeck_frok/dumate2api777 && npm start

# 终端 2：管理端
cd /Users/zcm/project_doc/internet_projeck_frok/dumate2api777 && node src/admin/server.js

# 终端 3：网页凭证网关
cd /Users/zcm/project_doc/internet_projeck_frok/dumate2api777 && npm run web-gateway
```

> 主网关若需要鉴权 Key，用环境变量传入：`DUMATE2API_KEY=<你的key> npm start`。

---

## 2. 验证是否启动成功

浏览器打开 `http://127.0.0.1:9081/#/web-accounts`，能看到账号列表即正常。

命令行快速探活：

```bash
# 管理端：返回 200 即正常
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9081/

# 主网关：需要鉴权，返回 401 表示进程活着（不是没起来）
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9080/v1/models
```

看端口占用与 PID：

```bash
lsof -nP -iTCP:9080 -iTCP:9081 -iTCP:9084 -sTCP:LISTEN | grep node
```

---

## 3. 挂了怎么办（ERR_CONNECTION_REFUSED）

浏览器报 `ERR_CONNECTION_REFUSED` / `localhost 拒绝了我们的连接请求`，说明**该端口没有进程监听**。处理步骤：

1. 按第 1 节对应服务的命令重新启动。
2. 若端口已被占用（启动日志报 `EADDRINUSE`），先查占用者：
   ```bash
   lsof -nP -iTCP:9081 -sTCP:LISTEN
   ```
   确认是本项目的旧进程再决定是否终止。
3. 启动后用第 2 节验证。

### 为什么会反复挂

在 AI 对话会话里用后台任务启动的进程，会随会话结束被系统回收——表现就是过一阵子 9081 又连不上了。**这不是代码崩溃，数据也不会丢**。按用户偏好，本项目不给 9081 配置开机自启或常驻守护，挂了手动拉起即可。

---

## 4. 注意事项

- 重启 9081 时**不要动 9080**：主网关上有其他编码工具在用，重启会打断它们。
- 恢复后账号数据从 `data/web-accounts.json` 读取，无需重新添加账号。
- 签到后余额会自动刷新为上游实时值（见签到余额回写修复）；若数字仍停在旧值，先看该账号的 `points_at` 时间戳是否更新。
