# ZCode 接入 dumate2api 配置清单

> 场景：在 ZCode（智谱 Z.ai 的 AI 编码客户端）里把本地 dumate2api 网关添加为「自定义供应商」，调用百度搭子通道的 24 个模型。
> 适用：macOS / Node ≥18。配置日期 2026-11-23，两个协议端点均已在本机实测通过。

---

## 0. 前置状态（已就绪，无需重复）

| 项 | 值 |
|---|---|
| 网关地址 | `http://127.0.0.1:9080`（主网关，四通道） |
| API Key | `dmk_8izq6au2FNvMLY1ABmTdVvAZAwD_titlJQJHlgK_T_o` |
| 搭子账号 | 已入库 1 个（含 BDUSS），`channels.dumate.ready=true` |
| OpenAI 端点 | `POST /v1/chat/completions` ✅ 实测 200 |
| Anthropic 端点 | `POST /v1/messages` ✅ 实测 200 |

启动网关（若未运行）：

```bash
cd /Users/zcm/project_doc/internet_projeck_frok/dumate2api777
DUMATE2API_KEY=dmk_8izq6au2FNvMLY1ABmTdVvAZAwD_titlJQJHlgK_T_o npm start
```

---

## 1. 选哪个协议：OpenAI（推荐）

ZCode 自定义供应商支持 OpenAI 与 Anthropic 两种兼容协议。dumate2api 两个都支持，但**推荐 OpenAI**：

- OpenAI 端点在网关侧的模型分类、积分计量与 `reasoning_content` 处理最完整。
- ZCode 对自定义模型的能力匹配（图片、思考强度）在 OpenAI 接口下更稳定。
- 唯一注意：OpenAI Chat 接口下 ZCode 可能按「不支持图片」处理纯文本模型；需要图片时用 Anthropic 端点并选多模态模型。

两个协议的实测结果：

| 协议 | Base URL（ZCode 里填这个） | ZCode 实际请求 | 状态 |
|---|---|---|---|
| **OpenAI Chat** | `http://127.0.0.1:9080/v1` | `POST /v1/chat/completions` | ✅ |
| Anthropic Messages | `http://127.0.0.1:9080` | `POST /v1/messages` | ✅ |

> 关键：**OpenAI 的 Base URL 要带 `/v1`，Anthropic 的不带**。填反了会得到 404。这与 Claude Code / Codex 的规则完全一致。

---

## 2. 图形界面配置步骤（推荐，ZCode 桌面端）

1. 打开 ZCode → 进入 **模型设置** 面板
   - 首次启动欢迎页选「使用 API Key」；或
   - 点击对话框里的模型名 → 模型选择器底部「管理模型」→ 设置 → 模型设置
2. 左侧供应商列表底部点 **「添加供应商」**
3. 按下面填写：

| 字段 | 填什么 |
|---|---|
| 名称 | `dumate`（任意可识别名字） |
| 厂商 / 协议 | 选自定义，协议选 **OpenAI 兼容** |
| API 基础 URL / Base URL | `http://127.0.0.1:9080/v1` |
| API Key | `dmk_8izq6au2FNvMLY1ABmTdVvAZAwD_titlJQJHlgK_T_o` |
| apiKeyRequired | 开（默认即为开） |

4. 点「保存」后，点 **「添加模型」**，逐个填入想用的模型 ID（见第 4 节清单）
5. 打开每个模型的**启用开关**
6. 对话框模型选择器里选中 `dumate` 供应商下的模型，发一句「你好」验证

---

## 3. 直接改配置文件（可选）

官方配置文件路径：`~/.zcode/v2/config.json`。

> 注意：ZCode 文档明确 `options` **只识别** `apiKey`、`baseURL`、`apiKeyRequired`、`headers` 等连接参数；手动塞进 `reasoning_effort`、`vl_high_resolution_images` 等字段**不会生效也不报错**。模型级高级参数走界面。

参考结构（字段名以你本机实际生成的为准——本机当前未安装 ZCode，无现成文件可对照）：

```json
{
  "providers": [
    {
      "name": "dumate",
      "type": "openai",
      "options": {
        "baseURL": "http://127.0.0.1:9080/v1",
        "apiKey": "dmk_8izq6au2FNvMLY1ABmTdVvAZAwD_titlJQJHlgK_T_o",
        "apiKeyRequired": true
      },
      "models": [
        { "id": "model-text", "name": "搭子默认档" },
        { "id": "glm-5", "name": "GLM-5.2" }
      ]
    }
  ]
}
```

改完需**重启 ZCode**生效。

---

## 4. 模型 ID 清单（24 个，全部无前缀）

ZCode「添加模型」时填的 ID 就是下面这些。填带 `qwen/`、`qoder/` 前缀的名字会路由到其他通道，别混进来。

| 用途 | 模型 ID | 实际档位 |
|---|---|---|
| 默认 | `model-text` | deepseek-v4.1-flash-low-latency |
| 长任务/重创作 | `glm-5` | glm-5.2 |
| GLM | `glm-53` / `glm-53-flash` | glm-5.3 / glm-5.3-flash |
| DeepSeek | `deepseek-v4-flash-0731` / `deepseek-v4-pro` / `deepseek-v41-flash` | 对应版本 |
| Kimi | `kimi-k3` / `kimi-k31` | kimi-k3 / kimi-k3.1-pro |
| Qwen | `qwen3.8-max` / `qwen38-flash` / `qwen2.5-vl-32b-instruct` / `qwen3.5-27b` / `qwen3.5-35b-a3b` / `qwen3.5-397b-a17b` | 对应版本 |
| 其他 | `doubao-seed-2-0-pro` / `ernie-4.5-turbo-vl-32k` | 对应版本 |
| 自动档 | `dm-auto-model/text.L0` / `.L1` / `.L2`、`dm-auto-model/mm.L0` / `.L1` / `.L2` | L0=deepseek-v4.1，L1=kimi-k3，L2=qwen3.8-max |
| 特殊 | `model-artifact-validate` | 制品校验，后端未实测，暂不加 |

**建议先只加 3 个**：`model-text`（默认）、`glm-5`（长任务）、`kimi-k3`（长上下文）。够用再补。

---

## 5. 模型高级参数（ZCode 界面里设）

| 参数 | 建议值 | 原因 |
|---|---|---|
| 最大输出 Token | 留空（跟随模型） | 网关已自动抬高到 65536+；ZCode 里手动调小反而可能导致空回复 |
| 上下文窗口 | 自定义供应商可改；建议按模型上限填：`model-text`/`glm-5` = `1000000`，`deepseek-v4-flash-0731` = `200000` | 填太大不会超，但会让 ZCode 的自动压缩来得更晚 |
| 思考强度 | 其他自定义模型一般只有「开启/关闭」两档 | GLM 思维链与正文共用 max_tokens，选 high/max 时输出预算消耗更快 |

---

## 6. 验证清单

```bash
KEY=dmk_8izq6au2FNvMLY1ABmTdVvAZAwD_titlJQJHlgK_T_o

# 1. 网关在线 & 搭子通道就绪
curl -s http://127.0.0.1:9080/health | grep -o '"dumate":{[^}]*}'

# 2. 模型列表（确认 ZCode 里填的 ID 都存在）
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:9080/v1/models

# 3. OpenAI 协议实测（ZCode 走的链路）
curl -s http://127.0.0.1:9080/v1/chat/completions \
  -H "Content-Type: application/json" -H "Authorization: Bearer $KEY" \
  -d '{"model":"model-text","max_tokens":80,"messages":[{"role":"user","content":"回复OK"}]}'
```

ZCode 界面里选中模型发一句「你好」，能正常返回即配置成功。

---

## 7. 常见坑

| 现象 | 原因 / 处理 |
|---|---|
| 404 | Base URL 填错：OpenAI 必须带 `/v1`，Anthropic 不能带 |
| 401 | Key 填错，或网关没带 `DUMATE2API_KEY` / 管理端没签发 key；模型端点强制鉴权 |
| 连接被拒 | 网关没启动；检查 `npm start` 终端是否还在 |
| 模型名报错 400 | 填了带前缀的名字（如 `qwen/pro`）；搭子模型一律无前缀 |
| 400 `setting 'max_tokens' and 'max_completion_tokens' at the same time is not supported` | **已在网关侧修复**（2026-11-23）。ZCode 3.19.1 会同时发这两个字段，上游只认 `max_tokens`。`normalizeTokenParams()` 已在 9080/9084 的四个协议入口做归一化；若仍出现，说明网关是改代码前启动的旧进程——重启网关即可：`npm start` / `npm run web-gateway` |
| 空回复 / `reasoning_budget_exhausted` | 思维链吃光输出预算；把 ZCode 的最大输出 Token 留空或调大 |
| 改了配置没生效 | ZCode 需重启；网关侧后端路由也在进程启动时加载，改配置后同样需重启网关 |
| 图片发不出去 | OpenAI Chat 兼容接口下部分模型被 ZCode 判为不支持图片；换 Anthropic 端点 + 多模态模型（`dm-auto-model/mm.L1` 等） |
