# Obsidian RAG Bridge v2.0

SillyTavern 扩展。纯浏览器端运行，零依赖零配置。

粘贴 Obsidian 世界书 Markdown → 自动分块 → 向量索引 → 对话时动态检索注入。

**无需 Node.js、无需服务器、无需配置文件。**

## 安装 (30秒)

### 方式 A: Git URL (推荐)

1. 推送到 GitHub / GitLab
2. ST → 扩展面板 → 安装扩展 → 输入 Git URL:
   ```
   https://github.com/<你的用户名>/st-obsidian-rag
   ```
3. ST 自动克隆并安装

### 方式 B: 手动复制

1. 将整个 `st-obsidian-rag/` 文件夹复制到:
   ```
   SillyTavern/data/default-user/extensions/obsidian-rag/
   ```

### 配置

打开「扩展」面板 → 找到「Obsidian RAG Bridge」

4. 填入 Embedding API 信息:
   - 本地 Ollama: URL `http://localhost:11434/v1` Key `ollama` Model `bge-m3`
   - OpenAI: URL `https://api.openai.com/v1` Key `sk-xxx` Model `text-embedding-3-small`
   - 点击「测试」确认连接

5. 粘贴世界书 Markdown 内容到文本框 → 点击「索引全部内容」

6. 勾选「启用自动检索」→ 正常对话即可

## 功能

| 特性 | 说明 |
|------|------|
| 纯浏览器端 | 无外部服务,所有处理在浏览器中完成 |
| IndexedDB 持久化 | 向量库存储在浏览器,重启无需重建 |
| Embedding 兼容 | Ollama / OpenAI / 任何兼容 API |
| 多文件加载 | 支持批量选择 .md 文件 |
| 自动分块 | 按标题+段落,保持语义完整 |
| 双链增强 | `[[链接]]` 自动提升权重 |
| Token 控制 | 去重+裁剪,防止上下文爆炸 |
| 调试模式 | 显示每次注入的知识内容 |
| `/rag` 命令 | 手动查询任意内容 |

## 界面说明

```
┌─────────────────────────────┐
│  Obsidian RAG Bridge        │
│  就绪 324 chunks | 1024维   │  ← 状态行
│─────────────────────────────│
│  Embedding API URL          │  ← API配置区
│  [http://localhost:11434/v1]│
│  API Key  [ollama      ]    │
│  Model    [bge-m3   ▼]     │
│  [测试连接]                   │
│─────────────────────────────│
│  世界书内容                   │  ← 输入区
│  ┌───────────────────────┐  │
│  │ # 星轮圣痕            │  │
│  │ ## 核心规则           │  │
│  │ ...粘贴.markdown...   │  │
│  └───────────────────────┘  │
│  [从文件加载] [索引全部] [清空]│
│─────────────────────────────│
│  检索设置                     │  ← 参数区
│  Top-K[5] 阈值[0.40] 上限[1500]│
│  ☑启用自动检索 ☐调试模式      │
│─────────────────────────────│
│  [测试检索:  愚者      ][检索]│  ← 测试区
│  结果预览...                  │
└─────────────────────────────┘
```

## 对比

| | v2.0 (本次) | v1.0 (旧) |
|---|---|---|
| 外部依赖 | 无 | Node.js + npm + SQLite |
| 配置文件 | 无 | config.json |
| 安装步骤 | 复制文件夹 | npm install + 配置 + 启动服务 |
| 向量存储 | IndexedDB (浏览器) | SQLite (文件) |
| 启动方式 | ST启动即用 | 需单独启动 server.js |
| 文件监听 | 手动加载 | chokidar 自动监听 |

## ST 版本要求

SillyTavern v1.12+
