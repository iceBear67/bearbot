import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { EvalFlags, Intrinsics, JSException, QuickJS, type JSValueHandle, type QuickJSOptions } from "quickjs-wasi";
import type { SubagentBridgeDefinition } from "../../shared/subagent-bridge.ts";

export const MAX_SCRIPT_BYTES = 64 * 1024;
export const DEFAULT_MEMORY_LIMIT = 32 * 1024 * 1024;
export const DEFAULT_STACK_SIZE = 256 * 1024;
export const DEFAULT_SLICE_TIMEOUT_MS = 2000;

const SANDBOX_INTRINSICS = Intrinsics.ALL;
const require = createRequire(import.meta.url);

type WasmInput = QuickJSOptions["wasm"];

let compiledWasmPromise: Promise<WasmInput> | null = null;

async function loadWasmModule(): Promise<WasmInput> {
  if (!compiledWasmPromise) {
    compiledWasmPromise = (async () => {
      const wasmPath = require.resolve("quickjs-wasi/quickjs.wasm");
      const bytes = readFileSync(wasmPath);
      const wasmRuntime = (globalThis as unknown as {
        WebAssembly?: { compile(source: Uint8Array): Promise<WasmInput> };
      }).WebAssembly;
      return wasmRuntime ? await wasmRuntime.compile(bytes) : bytes;
    })();
  }
  return compiledWasmPromise;
}

export function wrapWorkflowScript(script: string): string {
  return `(async () => {\n${script}\n})()`;
}

function adjustScriptLineNumbers(message: string): string {
  return message.replace(/workflow\.js:(\d+)/g, (_match, rawLine: string) => {
    const line = Number(rawLine);
    return `workflow.js:${Number.isFinite(line) && line > 1 ? line - 1 : rawLine}`;
  });
}

function formatSandboxError(error: unknown): string {
  if (error instanceof JSException) {
    const base = error.message || String(error);
    const stack = error.stack ? `\n${error.stack}` : "";
    return adjustScriptLineNumbers(`${base}${stack}`.trim());
  }
  if (error instanceof Error) return adjustScriptLineNumbers(error.message);
  return adjustScriptLineNumbers(String(error));
}

function readJsErrorHandle(vm: QuickJS, handle: JSValueHandle): Error {
  try {
    if (handle.isError) {
      const msgHandle = handle.getProp("message");
      const nameHandle = handle.getProp("name");
      const stackHandle = handle.getProp("stack");
      try {
        const name = nameHandle.isString ? nameHandle.toString() : "Error";
        const message = msgHandle.isString ? msgHandle.toString() : "";
        const stack = stackHandle.isString ? stackHandle.toString() : "";
        const full = message ? `${name}: ${message}` : name;
        const err = new Error(adjustScriptLineNumbers(full));
        if (stack) err.stack = adjustScriptLineNumbers(stack);
        return err;
      } finally {
        msgHandle.dispose();
        nameHandle.dispose();
        stackHandle.dispose();
      }
    }
    const dumped = vm.dump(handle);
    if (typeof dumped === "string") return new Error(adjustScriptLineNumbers(dumped));
    try {
      return new Error(adjustScriptLineNumbers(JSON.stringify(dumped)));
    } catch {
      return new Error(adjustScriptLineNumbers(String(dumped)));
    }
  } catch (error) {
    return new Error(formatSandboxError(error));
  }
}

export interface PhaseOptionsInput {
  timeoutMs?: number;
  maxSubagents?: number;
}

export interface SpawnSpecInput {
  agent: string;
  task: string;
  label?: string;
  model?: string;
  timeoutMs?: number;
  extraTools?: string[];
  allowFailure?: boolean;
}

export interface SpawnAllOptionsInput {
  concurrency?: number;
  failFast?: boolean;
}

export interface ResumeOptionsInput {
  instruction?: string;
  model?: string;
  timeoutMs?: number;
  allowFailure?: boolean;
}

export interface SandboxSubagentResult {
  ok: boolean;
  runId: string;
  agent: string;
  label?: string;
  model?: string;
  status: "completed" | "failed" | "timed_out" | "stopped";
  summary: string;
  summaryTruncated: boolean;
  error?: string;
  artifactPath: string;
  resumable: boolean;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  resumeCount: number;
}

export interface SandboxSubagentTaskHandle {
  readonly runId: string;
  readonly agent: string;
  readonly label?: string;
  readonly model?: string;
  wait(): Promise<SandboxSubagentResult>;
  steer(message: string): Promise<void>;
  stop(reason?: string): Promise<void>;
}

export interface PhaseSubagentSnapshot {
  runId: string;
  agent: string;
  label?: string;
  model?: string;
  status: string;
  artifactPath?: string;
  summaryPreview?: string;
  error?: string;
  resumable: boolean;
  turns: number;
  toolCalls: number;
  totalTokens: number;
  resumeCount: number;
}

export interface PhaseHostBindings {
  readonly name: string;
  readonly key: string;
  readonly index: number;
  readonly previousRuns: readonly PhaseSubagentSnapshot[];
  readonly signal: AbortSignal;
  isActive(): boolean;
  spawn(spec: SpawnSpecInput): Promise<SandboxSubagentResult>;
  start(spec: SpawnSpecInput): Promise<SandboxSubagentTaskHandle>;
  spawnAll(specs: SpawnSpecInput[], options?: SpawnAllOptionsInput): Promise<SandboxSubagentResult[]>;
  resume(runId: string, options?: ResumeOptionsInput): Promise<SandboxSubagentResult>;
  log(message: string, data?: unknown): void;
}

export interface WorkflowHostBindings {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly model: string | null;
  agents(): Promise<SubagentBridgeDefinition[]>;
  runPhase(
    name: string,
    options: PhaseOptionsInput | undefined,
    executor: (phase: PhaseHostBindings) => Promise<unknown>,
  ): Promise<unknown>;
  parseJson(text: string): unknown;
  truncate(text: string, maxChars: number): string;
  readArtifact(artifactPath: string, options?: { offset?: number; maxBytes?: number }): Promise<{ content: string; truncated: boolean }>;
  sleep(ms: number): Promise<void>;
  log(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}

export interface SandboxRunOptions {
  script: string;
  host: WorkflowHostBindings;
  signal: AbortSignal;
  memoryLimit?: number;
  maxStackSize?: number;
  sliceTimeoutMs?: number;
}

/** 同步检查工作流脚本体积与 JavaScript 语法，在派发后台任务前即刻报错。 */
export async function validateWorkflowScript(script: string): Promise<void> {
  if (typeof script !== "string" || script.trim() === "") {
    throw new Error("script 不能为空");
  }
  const bytes = Buffer.byteLength(script, "utf8");
  if (bytes > MAX_SCRIPT_BYTES) {
    throw new Error(`script 大小为 ${bytes} 字节，超过上限 ${MAX_SCRIPT_BYTES} 字节`);
  }
  const wasm = await loadWasmModule();
  const vm = await QuickJS.create({
    wasm,
    memoryLimit: 8 * 1024 * 1024,
    maxStackSize: DEFAULT_STACK_SIZE,
    intrinsics: SANDBOX_INTRINSICS,
  });
  try {
    vm.compile(wrapWorkflowScript(script), "workflow.js", EvalFlags.STRICT);
  } catch (error) {
    throw new Error(`工作流脚本语法错误：${formatSandboxError(error)}`);
  } finally {
    vm.dispose();
  }
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(String(error));
}

function formatConsoleArgs(vm: QuickJS, args: JSValueHandle[]): string {
  return args
    .map((arg) => {
      const value = vm.dump(arg);
      if (typeof value === "string") return value;
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    })
    .join(" ");
}

/** 在隔离 QuickJS WASM 实例中异步执行工作流脚本，返回可序列化的最终结果。 */
export async function executeWorkflowScript(options: SandboxRunOptions): Promise<unknown> {
  const { script, host, signal } = options;
  const memoryLimit = options.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
  const maxStackSize = options.maxStackSize ?? DEFAULT_STACK_SIZE;
  const sliceTimeoutMs = options.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS;

  if (signal.aborted) {
    throw toError(signal.reason ?? new Error("工作流已取消"));
  }

  const wasm = await loadWasmModule();
  let disposed = false;
  let sliceDeadline = Number.POSITIVE_INFINITY;
  let sliceTimedOut = false;

  const vm = await QuickJS.create({
    wasm,
    memoryLimit,
    maxStackSize,
    intrinsics: SANDBOX_INTRINSICS,
    interruptHandler: () => {
      if (signal.aborted) return true;
      if (Date.now() > sliceDeadline) {
        sliceTimedOut = true;
        return true;
      }
      return false;
    },
  });

  let fatalError: Error | null = null;
  let rejectFatal!: (err: Error) => void;
  const fatalPromise = new Promise<never>((_resolve, reject) => {
    rejectFatal = reject;
  });

  const triggerFatal = (err: Error): void => {
    if (fatalError !== null) return;
    fatalError = err;
    rejectFatal(err);
  };

  const runSlice = <T>(fn: () => T): T => {
    sliceTimedOut = false;
    sliceDeadline = Date.now() + sliceTimeoutMs;
    try {
      return fn();
    } catch (error) {
      if (sliceTimedOut) {
        throw new Error(`工作流脚本单次同步执行超过 ${sliceTimeoutMs}ms 上限，已被强制中断（请检查是否存在死循环）`);
      }
      throw error;
    } finally {
      sliceDeadline = Number.POSITIVE_INFINITY;
    }
  };

  const pumpJobs = (): void => {
    if (disposed) return;
    try {
      runSlice(() => vm.executePendingJobs());
    } catch (error) {
      triggerFatal(new Error(formatSandboxError(error)));
    }
  };

  const bridgeAsync = <T>(
    run: () => Promise<T>,
    toHandle?: (value: T) => JSValueHandle,
  ): JSValueHandle => {
    const deferred = vm.newPromise();
    Promise.resolve()
      .then(run)
      .then(
        (value) => {
          if (disposed) return;
          const handle = toHandle ? toHandle(value) : vm.hostToHandle(value);
          try {
            deferred.resolve(handle);
          } finally {
            handle.dispose();
          }
          pumpJobs();
        },
        (error) => {
          if (disposed) return;
          const errHandle = vm.newError(toError(error));
          try {
            deferred.reject(errHandle);
          } finally {
            errHandle.dispose();
          }
          pumpJobs();
        },
      );
    return deferred.handle;
  };

  const retainedHandles: JSValueHandle[] = [];

  const buildTaskHandleObject = (handle: SandboxSubagentTaskHandle): JSValueHandle => {
    const obj = vm.newObject();
    const runIdVal = vm.newString(handle.runId);
    const agentVal = vm.newString(handle.agent);
    obj.defineProp("runId", runIdVal, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("agent", agentVal, { enumerable: true, writable: false, configurable: false });
    runIdVal.dispose();
    agentVal.dispose();
    if (handle.label !== undefined) {
      const labelVal = vm.newString(handle.label);
      obj.defineProp("label", labelVal, { enumerable: true, writable: false, configurable: false });
      labelVal.dispose();
    }
    if (handle.model !== undefined) {
      const modelVal = vm.newString(handle.model);
      obj.defineProp("model", modelVal, { enumerable: true, writable: false, configurable: false });
      modelVal.dispose();
    }
    const waitFn = vm.newEphemeralFunction(() => bridgeAsync(() => handle.wait()));
    const steerFn = vm.newEphemeralFunction((msgHandle?: JSValueHandle) => {
      const message = msgHandle ? String(vm.dump(msgHandle) ?? "") : "";
      return bridgeAsync(() => handle.steer(message));
    });
    const stopFn = vm.newEphemeralFunction((reasonHandle?: JSValueHandle) => {
      const reason = reasonHandle && !reasonHandle.isUndefined ? String(vm.dump(reasonHandle)) : undefined;
      return bridgeAsync(() => handle.stop(reason));
    });
    obj.defineProp("wait", waitFn, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("steer", steerFn, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("stop", stopFn, { enumerable: true, writable: false, configurable: false });
    retainedHandles.push(waitFn, steerFn, stopFn);
    return obj;
  };

  const buildPhaseObject = (phaseHost: PhaseHostBindings): { obj: JSValueHandle; cleanup: () => void } => {
    const obj = vm.newObject();
    const nameVal = vm.newString(phaseHost.name);
    const keyVal = vm.newString(phaseHost.key);
    const indexVal = vm.newNumber(phaseHost.index);
    const prevVal = vm.hostToHandle(phaseHost.previousRuns);
    obj.defineProp("name", nameVal, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("key", keyVal, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("index", indexVal, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("previousRuns", prevVal, { enumerable: true, writable: false, configurable: false });
    nameVal.dispose();
    keyVal.dispose();
    indexVal.dispose();
    prevVal.dispose();

    const ensureActive = (): void => {
      if (!phaseHost.isActive()) {
        throw new Error(`阶段 ${phaseHost.name} 已结束，不能在阶段外调用其方法`);
      }
    };

    const spawnFn = vm.newEphemeralFunction((specHandle?: JSValueHandle) => {
      const spec = (specHandle ? vm.dump(specHandle) : undefined) as SpawnSpecInput;
      return bridgeAsync(async () => {
        ensureActive();
        return await phaseHost.spawn(spec);
      });
    });

    const startFn = vm.newEphemeralFunction((specHandle?: JSValueHandle) => {
      const spec = (specHandle ? vm.dump(specHandle) : undefined) as SpawnSpecInput;
      return bridgeAsync(
        async () => {
          ensureActive();
          return await phaseHost.start(spec);
        },
        (handle) => buildTaskHandleObject(handle),
      );
    });

    const spawnAllFn = vm.newEphemeralFunction((specsHandle?: JSValueHandle, optsHandle?: JSValueHandle) => {
      const specs = (specsHandle ? vm.dump(specsHandle) : undefined) as SpawnSpecInput[];
      const opts = (optsHandle && !optsHandle.isUndefined ? vm.dump(optsHandle) : undefined) as SpawnAllOptionsInput | undefined;
      return bridgeAsync(async () => {
        ensureActive();
        return await phaseHost.spawnAll(specs, opts);
      });
    });

    const resumeFn = vm.newEphemeralFunction((runIdHandle?: JSValueHandle, optsHandle?: JSValueHandle) => {
      const runId = runIdHandle ? String(vm.dump(runIdHandle) ?? "") : "";
      const opts = (optsHandle && !optsHandle.isUndefined ? vm.dump(optsHandle) : undefined) as ResumeOptionsInput | undefined;
      return bridgeAsync(async () => {
        ensureActive();
        return await phaseHost.resume(runId, opts);
      });
    });

    const logFn = vm.newEphemeralFunction((msgHandle?: JSValueHandle, dataHandle?: JSValueHandle) => {
      ensureActive();
      const message = msgHandle ? String(vm.dump(msgHandle) ?? "") : "";
      const data = dataHandle && !dataHandle.isUndefined ? vm.dump(dataHandle) : undefined;
      phaseHost.log(message, data);
      return vm.undefined;
    });

    obj.defineProp("spawn", spawnFn, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("start", startFn, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("spawnAll", spawnAllFn, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("resume", resumeFn, { enumerable: true, writable: false, configurable: false });
    obj.defineProp("log", logFn, { enumerable: true, writable: false, configurable: false });
    const phaseFns = [spawnFn, startFn, spawnAllFn, resumeFn, logFn];
    return {
      obj,
      cleanup: () => {
        if (disposed) return;
        for (const fn of phaseFns) fn.dispose();
      },
    };
  };

  const onAbort = (): void => {
    triggerFatal(toError(signal.reason ?? new Error("工作流已取消")));
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    // 注入只读 wf 对象。
    const wfObj = vm.newObject();
    const idVal = vm.newString(host.id);
    const nameVal = vm.newString(host.name);
    const inputVal = vm.hostToHandle(host.input === undefined ? null : host.input);
    const modelVal = host.model === null ? vm.null : vm.newString(host.model);
    wfObj.defineProp("id", idVal, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("name", nameVal, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("input", inputVal, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("model", modelVal, { enumerable: true, writable: false, configurable: false });
    idVal.dispose();
    nameVal.dispose();
    inputVal.dispose();
    if (host.model !== null) modelVal.dispose();

    const agentsFn = vm.newFunction("wf.agents", () => bridgeAsync(() => host.agents()));

    const phaseFn = vm.newFunction("wf.phase", (...args: JSValueHandle[]) => {
      const nameArg = args[0];
      const name = nameArg && nameArg.isString ? nameArg.toString() : String(nameArg ? vm.dump(nameArg) ?? "" : "");
      let phaseOptions: PhaseOptionsInput | undefined;
      let fnHandle: JSValueHandle | undefined;
      if (args.length === 2) {
        fnHandle = args[1];
      } else if (args.length >= 3) {
        phaseOptions = args[1] && !args[1].isUndefined ? (vm.dump(args[1]) as PhaseOptionsInput) : undefined;
        fnHandle = args[2];
      }
      if (!fnHandle || !fnHandle.isFunction) {
        return bridgeAsync(async () => {
          throw new Error("wf.phase 需要提供异步回调函数：wf.phase(name, [options], fn)");
        });
      }
      const fnDup = fnHandle.dup();
      return bridgeAsync(async () => {
        try {
          return await host.runPhase(name, phaseOptions, async (phaseHost) => {
            if (disposed) throw new Error("工作流沙箱已释放");
            const { obj: phaseObj, cleanup: cleanupPhaseFns } = buildPhaseObject(phaseHost);
            let callResult: JSValueHandle;
            try {
              try {
                callResult = runSlice(() => vm.callFunction(fnDup, vm.undefined, phaseObj));
              } finally {
                phaseObj.dispose();
              }
              try {
                if (!callResult.isPromise) {
                  return vm.dump(callResult);
                }
                vm.markPromiseHandled(callResult);
                pumpJobs();
                const abortWait = new Promise<never>((_res, rej) => {
                  if (phaseHost.signal.aborted) {
                    rej(toError(phaseHost.signal.reason ?? new Error(`阶段 ${phaseHost.name} 已中止`)));
                    return;
                  }
                  phaseHost.signal.addEventListener(
                    "abort",
                    () => rej(toError(phaseHost.signal.reason ?? new Error(`阶段 ${phaseHost.name} 已中止`))),
                    { once: true },
                  );
                });
                const settled = await Promise.race([vm.resolvePromise(callResult), abortWait, fatalPromise]);
                if ("error" in settled) {
                  try {
                    throw readJsErrorHandle(vm, settled.error);
                  } finally {
                    settled.error.dispose();
                  }
                }
                try {
                  return vm.dump(settled.value);
                } finally {
                  settled.value.dispose();
                }
              } finally {
                callResult.dispose();
              }
            } finally {
              cleanupPhaseFns();
            }
          });
        } finally {
          if (!disposed) fnDup.dispose();
        }
      });
    });

    const parseJsonFn = vm.newFunction("wf.parseJson", (textHandle?: JSValueHandle) => {
      const raw = textHandle ? String(vm.dump(textHandle) ?? "") : "";
      return vm.hostToHandle(host.parseJson(raw));
    });

    const truncateFn = vm.newFunction("wf.truncate", (textHandle?: JSValueHandle, maxHandle?: JSValueHandle) => {
      const raw = textHandle ? String(vm.dump(textHandle) ?? "") : "";
      const maxChars = maxHandle ? Number(vm.dump(maxHandle)) : 4000;
      return vm.newString(host.truncate(raw, maxChars));
    });

    const readArtifactFn = vm.newFunction("wf.readArtifact", (pathHandle?: JSValueHandle, optsHandle?: JSValueHandle) => {
      const artifactPath = pathHandle ? String(vm.dump(pathHandle) ?? "") : "";
      const opts = optsHandle && !optsHandle.isUndefined ? (vm.dump(optsHandle) as { offset?: number; maxBytes?: number }) : undefined;
      return bridgeAsync(() => host.readArtifact(artifactPath, opts));
    });

    const sleepFn = vm.newFunction("wf.sleep", (msHandle?: JSValueHandle) => {
      const ms = msHandle ? Number(vm.dump(msHandle)) : 0;
      return bridgeAsync(() => host.sleep(ms));
    });

    const logFn = vm.newFunction("wf.log", (msgHandle?: JSValueHandle, dataHandle?: JSValueHandle) => {
      const message = msgHandle ? String(vm.dump(msgHandle) ?? "") : "";
      const data = dataHandle && !dataHandle.isUndefined ? vm.dump(dataHandle) : undefined;
      host.log("info", message, data);
      return vm.undefined;
    });

    wfObj.defineProp("agents", agentsFn, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("phase", phaseFn, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("parseJson", parseJsonFn, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("truncate", truncateFn, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("readArtifact", readArtifactFn, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("sleep", sleepFn, { enumerable: true, writable: false, configurable: false });
    wfObj.defineProp("log", logFn, { enumerable: true, writable: false, configurable: false });
    agentsFn.dispose();
    phaseFn.dispose();
    parseJsonFn.dispose();
    truncateFn.dispose();
    readArtifactFn.dispose();
    sleepFn.dispose();
    logFn.dispose();

    vm.defineProp(vm.global, "wf", wfObj, { enumerable: true, writable: false, configurable: false });
    wfObj.dispose();

    // 注入轻量 console，方便脚本调试输出进入工作流日志。
    const consoleObj = vm.newObject();
    const consoleLog = vm.newFunction("console.log", (...args) => {
      host.log("info", formatConsoleArgs(vm, args));
      return vm.undefined;
    });
    const consoleWarn = vm.newFunction("console.warn", (...args) => {
      host.log("warn", formatConsoleArgs(vm, args));
      return vm.undefined;
    });
    const consoleError = vm.newFunction("console.error", (...args) => {
      host.log("error", formatConsoleArgs(vm, args));
      return vm.undefined;
    });
    consoleObj.defineProp("log", consoleLog, { enumerable: true, writable: false, configurable: false });
    consoleObj.defineProp("warn", consoleWarn, { enumerable: true, writable: false, configurable: false });
    consoleObj.defineProp("error", consoleError, { enumerable: true, writable: false, configurable: false });
    consoleLog.dispose();
    consoleWarn.dispose();
    consoleError.dispose();
    vm.defineProp(vm.global, "console", consoleObj, { enumerable: true, writable: false, configurable: false });
    consoleObj.dispose();

    // 禁用脚本内部的 eval() 与 Function/AsyncFunction/GeneratorFunction/AsyncGeneratorFunction 构造函数。
    const lockdown = runSlice(() =>
      vm.evalCode(
        `(() => {
          const deny = () => {
            throw new Error("工作流沙箱禁止使用 eval 或 Function 构造函数动态求值");
          };
          const fnProto = Function.prototype;
          function BlockedFunction() {
            deny();
          }
          Object.defineProperty(BlockedFunction, "prototype", {
            value: fnProto,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.defineProperty(globalThis, "eval", {
            value: deny,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.defineProperty(globalThis, "Function", {
            value: BlockedFunction,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          const protos = [
            fnProto,
            Object.getPrototypeOf(async function () {}),
            Object.getPrototypeOf(function* () {}),
            Object.getPrototypeOf(async function* () {}),
          ];
          for (const proto of protos) {
            Object.defineProperty(proto, "constructor", {
              value: BlockedFunction,
              writable: false,
              enumerable: false,
              configurable: false,
            });
          }
        })()`,
        "lockdown.js",
        EvalFlags.STRICT,
      ),
    );
    lockdown.dispose();

    const evalResult = runSlice(() => vm.evalCode(wrapWorkflowScript(script), "workflow.js", EvalFlags.STRICT));
    try {
      if (!evalResult.isPromise) {
        return vm.dump(evalResult);
      }
      vm.markPromiseHandled(evalResult);
      pumpJobs();
      const settled = await Promise.race([vm.resolvePromise(evalResult), fatalPromise]);
      if ("error" in settled) {
        try {
          throw readJsErrorHandle(vm, settled.error);
        } finally {
          settled.error.dispose();
        }
      }
      try {
        return vm.dump(settled.value);
      } finally {
        settled.value.dispose();
      }
    } finally {
      evalResult.dispose();
    }
  } catch (error) {
    if (fatalError !== null) throw fatalError;
    throw new Error(formatSandboxError(error));
  } finally {
    signal.removeEventListener("abort", onAbort);
    for (const h of retainedHandles.splice(0)) h.dispose();
    disposed = true;
    vm.dispose();
  }
}
