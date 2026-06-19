# 安装 (30秒)

## 1. 准备 Embedding 服务

### 选项 A: Ollama (推荐)

```bash
curl -fsSL https://ollama.com/install.sh | sh
ollama pull bge-m3
```

### 选项 B: OpenAI API

无需安装。准备好 API Key 即可。

### 选项 C: 任何 OpenAI 兼容 API

填入对应的 URL + Key + Model。

## 2. 安装扩展

```bash
cp -r extension/ SillyTavern/data/default-user/extensions/obsidian-rag/
```

重启 SillyTavern。

## 3. 打开设置

ST 顶部 → 扩展面板(拼图图标) → 找到「Obsidian RAG Bridge」

## 4. 配置

### 4.1 填入 API 信息

| 字段 | Ollama | OpenAI |
|------|--------|--------|
| URL | `http://localhost:11434/v1` | `https://api.openai.com/v1` |
| Key | `ollama` | `sk-xxx` |
| Model | `bge-m3` | `text-embedding-3-small` |

点击「测试」确认连接。

### 4.2 加载世界书

两种方式:

A) **粘贴**: 将所有 `.md` 文件内容合并粘贴到文本框

B) **文件加载**: 点击「从文件加载」→ 批量选择 `.md` 文件

> 合并文件命令 (Linux/Mac):
> ```bash
> find /path/to/vault -name '*.md' ! -path '*/.templates/*' -exec cat {} + > worldbook.txt
> ```

### 4.3 索引

点击「索引全部内容」。等待进度条完成。

> 324 chunks 使用 Ollama bge-m3 约需 1~2 分钟

### 4.4 启用

勾选「启用自动检索」。完成。

## 5. 使用

正常对话。每条消息自动检索+注入。

手动查询: 输入框输入 `/rag <查询内容>`

状态查询: `/rag status`

## 故障排除

| 问题 | 解决 |
|------|------|
| 测试连接失败 | 确认 Embedding 服务已启动。`curl URL/embeddings` 测试 |
| 索引按钮无反应 | 确认已粘贴内容。检查浏览器控制台 (F12) |
| 检索无结果 | 降低阈值(如 0.30)。确认索引已完成 |
| 扩展不显示 | 确认文件夹名称为 `obsidian-rag`。重启 ST |
| 注入无效 | 确认「启用自动检索」已勾选 |
