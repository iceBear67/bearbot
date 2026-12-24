/**
 * 隔离测试进程环境变量，避免在 bearbot 运行环境内执行 vitest 时继承宿主的
 * BEARBOT_* 或 PI_CODING_AGENT_DIR 而误连正在运行的守护进程。
 */
for (const key of Object.keys(process.env)) {
  if (key.startsWith("BEARBOT_") || key === "PI_CODING_AGENT_DIR") {
    delete process.env[key];
  }
}
