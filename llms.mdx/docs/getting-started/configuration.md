# 配置模型服务 (/bearbot/docs/getting-started/configuration)

bearbot 由三部分依赖模型的能力组成：**Agent 主体**、**Classifier（检查成员回合的工具调用）** 和 **Recovery（故障修复 Agent）**。三者可以共用同一套模型服务，也可以分别配置。

## 交互式登录 [#交互式登录]

推荐先启动容器，再在容器中交互式登录模型服务：

```sh
docker exec -it bearbot bearbotd login
```

命令会在容器中启动交互式 pi，在其中执行 `/login`，选择模型服务并完成登录。登录成功后凭据保存到 `profile/agent/auth.json`，Agent 与 Classifier 共用这份凭据。

在 `workspace/.pi/settings.json` 中指定 Agent 的默认模型：

```json
{
  "defaultProvider": "deepseek",
  "defaultModel": "deepseek-chat"
}
```

Classifier 的模型写成 `<服务ID>/<模型ID>`：

```toml
[classifier]
enabled = true
model = "deepseek/deepseek-chat"
```

注意： `config/bearbot.example.toml` 的 `[agent.env]` 与 `[recovery.env]` 引用了模型服务凭据的环境变量。使用交互式登录时删除这两个变量，或者先在 `.env` 中提供对应变量；变量不存在时 daemon 启动失败。

## 手动配置 pi 的模型提供商 [#手动配置-pi-的模型提供商]

自定义模型服务写在挂载目录的 `profile/agent/models.json` 中，支持 `openai-completions` 接口：

```json
{
  "providers": {
    "deepseek": {
      "name": "DeepSeek API",
      "baseUrl": "https://api.deepseek.com/v1",
      "api": "openai-completions",
      "apiKey": "sk-your-key-here",
      "models": [
        {
          "id": "deepseek-chat",
          "name": "DeepSeek-V3",
          "contextWindow": 65536,
          "maxTokens": 8192
        }
      ]
    }
  }
}
```

## Recovery 的模型凭据 [#recovery-的模型凭据]

Recovery 使用独立的模型配置，不读取 `profile/agent/auth.json`。在 `config/recovery/` 下放置 `settings.json`，并在 `models.json` 或 `auth.json` 中提供服务凭据，或者在 `bearbot.toml` 的 `[recovery.env]` 中提供凭据环境变量。

`settings.json` 需要写明 `defaultProvider` 并确保对应的服务有可用凭据；否则 recovery 无法运行，bot 会直接进入维护状态。

完整字段说明见 [配置参考](/docs/reference/config)，目录结构见 [文件与目录布局](/docs/reference/files)。