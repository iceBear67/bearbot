import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { EvalFlags, Intrinsics, JSException, QuickJS, type JSValueHandle, type QuickJSOptions } from "quickjs-wasi";
import type { SubagentBridgeCompletion, SubagentBridgeDefinition } from "../../shared/subagent-bridge.ts";
import type { AskRequestInput, SandboxAskResult } from "./ask.ts";
import type { PhaseSubagentRef } from "./store.ts";

export const MAX_SCRIPT_BYTES = 64 * 1024;
export const DEFAULT_MEMORY_LIMIT = 32 * 1024 * 1024;
export const DEFAULT_STACK_SIZE = 256 * 1024;
export const DEFAULT_SLICE_TIMEOUT_MS = 2000;

const READONLY_PROP = { enumerable: true, writable: false, configurable: false } as const;
const LOCKDOWN_SCRIPT = `(() => {
  const deny = () => { throw new Error("工作流沙箱禁止使用 eval 或 Function 构造函数动态求值"); };
  const fnProto = Function.prototype;
  const ro = (value) => ({ value, writable: false, enumerable: false, configurable: false });
  function BlockedFunction() { deny(); }
  Object.defineProperty(BlockedFunction, "prototype", ro(fnProto));
  Object.defineProperty(globalThis, "eval", ro(deny));
  Object.defineProperty(globalThis, "Function", ro(BlockedFunction));
  for (const proto of [fnProto, Object.getPrototypeOf(async function () {}), Object.getPrototypeOf(function* () {}), Object.getPrototypeOf(async function* () {})]) {
    Object.defineProperty(proto, "constructor", ro(BlockedFunction));
  }
})()`;

const require = createRequire(import.meta.url);
type WasmInput = QuickJSOptions["wasm"];
let compiledWasmPromise: Promise<WasmInput> | null = null;

async function loadWasmModule(): Promise<WasmInput> {
  if (!compiledWasmPromise) {
    compiledWasmPromise = (async () => {
      const bytes = readFileSync(require.resolve("quickjs-wasi/quickjs.wasm"));
      const wasmRuntime = (globalThis as unknown as {
        WebAssembly?: { compile(source: Uint8Array): Promise<WasmInput> };
      }).WebAssembly;
      return wasmRuntime ? await wasmRuntime.compile(bytes) : bytes;
    })();
  }
  return compiledWasmPromise;
}

export const wrapWorkflowScript = (script: string): string => `(async () => {\n${script}\n})()`;

const adjustScriptLineNumbers = (message: string): string =>
  message.replace(/workflow\.js:(\d+)/g, (_m, rawLine: string) => {
    const line = Number(rawLine);
    return `workflow.js:${Number.isFinite(line) && line > 1 ? line - 1 : rawLine}`;
  });

const formatSandboxError = (error: unknown): string => {
  if (error instanceof JSException) {
    return adjustScriptLineNumbers(`${error.message || String(error)}${error.stack ? `\n${error.stack}` : ""}`.trim());
  }
  return adjustScriptLineNumbers(error instanceof Error ? error.message : String(error));
};

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

function readJsErrorHandle(vm: QuickJS, handle: JSValueHandle): Error {
  try {
    if (handle.isError) {
      return vm.withScope(() => {
        const nameHandle = handle.getProp("name");
        const msgHandle = handle.getProp("message");
        const stackHandle = handle.getProp("stack");
        const name = nameHandle.isString ? nameHandle.toString() : "Error";
        const message = msgHandle.isString ? msgHandle.toString() : "";
        const stack = stackHandle.isString ? stackHandle.toString() : "";
        const err = new Error(adjustScriptLineNumbers(message ? `${name}: ${message}` : name));
        if (stack) err.stack = adjustScriptLineNumbers(stack);
        return err;
      });
    }
    const dumped = vm.dump(handle);
    if (typeof dumped === "string") return new Error(adjustScriptLineNumbers(dumped));
    try { return new Error(adjustScriptLineNumbers(JSON.stringify(dumped))); }
    catch { return new Error(adjustScriptLineNumbers(String(dumped))); }
  } catch (error) {
    return new Error(formatSandboxError(error));
  }
}

export interface PhaseOptionsInput {
  timeoutMs?: number;
  maxSubagents?: number;
  memoryStore?: string;
}

export interface SpawnSpecInput {
  agent: string;
  task: string;
  label?: string;
  model?: string;
  timeoutMs?: number;
  extraTools?: string[];
  memoryStore?: string;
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

export type ResumeInput = string | ResumeOptionsInput;

export interface MemoryStoreHostBindings {
  readonly name: string;
  read(): string;
  append(text: string): string;
  write(text: string): string;
  clear(): void;
}

export interface WorkflowMemoryHostBindings {
  currentName(): string;
  read(): string;
  append(text: string): string;
  write(text: string): string;
  clear(): void;
  use(storeName: string): MemoryStoreHostBindings;
  store(storeName: string): MemoryStoreHostBindings;
  stores(): string[];
}

export interface SandboxSubagentResult
  extends Pick<
    SubagentBridgeCompletion,
    "runId" | "agent" | "status" | "error" | "artifactPath" | "resumable" | "turns" | "toolCalls" | "totalTokens" | "resumeCount"
  > {
  ok: boolean;
  label?: string;
  model?: string;
  summary: string;
  summaryTruncated: boolean;
}

export interface SandboxSubagentTaskHandle extends Pick<SandboxSubagentResult, "runId" | "agent" | "label" | "model"> {
  wait(): Promise<SandboxSubagentResult>;
  steer(message: string): Promise<void>;
  stop(reason?: string): Promise<void>;
}

export type PhaseSubagentSnapshot = Omit<PhaseSubagentRef, "startedAt" | "endedAt">;

export interface SandboxCustomMethodBinding {
  readonly namespace?: string;
  readonly name: string;
  invoke(args: unknown[]): unknown | Promise<unknown>;
}

export interface PhaseHostBindings {
  readonly name: string;
  readonly key: string;
  readonly index: number;
  readonly previousRuns: readonly PhaseSubagentSnapshot[];
  readonly memory: MemoryStoreHostBindings;
  readonly signal: AbortSignal;
  readonly customMethods?: readonly SandboxCustomMethodBinding[];
  isActive(): boolean;
  spawn(spec: SpawnSpecInput): Promise<SandboxSubagentResult>;
  start(spec: SpawnSpecInput): Promise<SandboxSubagentTaskHandle>;
  spawnAll(specs: SpawnSpecInput[], options?: SpawnAllOptionsInput): Promise<SandboxSubagentResult[]>;
  resume(runId: string, promptOrOptions?: ResumeInput): Promise<SandboxSubagentResult>;
  startResume(runId: string, promptOrOptions?: ResumeInput): Promise<SandboxSubagentTaskHandle>;
  ask(request: AskRequestInput): Promise<SandboxAskResult>;
  log(message: string, data?: unknown): void;
}

export interface WorkflowHostBindings {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly model: string | null;
  readonly memory: WorkflowMemoryHostBindings;
  readonly customMethods?: readonly SandboxCustomMethodBinding[];
  agents(): Promise<SubagentBridgeDefinition[]>;
  runPhase(
    name: string,
    options: PhaseOptionsInput | undefined,
    executor: (phase: PhaseHostBindings) => Promise<unknown>,
  ): Promise<unknown>;
  ask(request: AskRequestInput): Promise<SandboxAskResult>;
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
  if (typeof script !== "string" || script.trim() === "") throw new Error("script 不能为空");
  const bytes = Buffer.byteLength(script, "utf8");
  if (bytes > MAX_SCRIPT_BYTES) throw new Error(`script 大小为 ${bytes} 字节，超过上限 ${MAX_SCRIPT_BYTES} 字节`);
  const vm = await QuickJS.create({
    wasm: await loadWasmModule(),
    memoryLimit: 8 * 1024 * 1024,
    maxStackSize: DEFAULT_STACK_SIZE,
    intrinsics: Intrinsics.ALL,
  });
  try {
    vm.compile(wrapWorkflowScript(script), "workflow.js", EvalFlags.STRICT);
  } catch (error) {
    throw new Error(`工作流脚本语法错误：${formatSandboxError(error)}`);
  } finally {
    vm.dispose();
  }
}

const formatConsoleArgs = (vm: QuickJS, args: JSValueHandle[]): string =>
  args
    .map((arg) => {
      const value = vm.dump(arg);
      if (typeof value === "string") return value;
      try { return JSON.stringify(value); } catch { return String(value); }
    })
    .join(" ");

const defineReadonly = (target: JSValueHandle, props: Record<string, JSValueHandle | undefined>): void => {
  for (const [k, v] of Object.entries(props)) {
    if (v !== undefined) target.defineProp(k, v, READONLY_PROP);
  }
};

/** 在隔离 QuickJS WASM 实例中异步执行工作流脚本，返回可序列化的最终结果。 */
export async function executeWorkflowScript(options: SandboxRunOptions): Promise<unknown> {
  const { script, host, signal } = options;
  const memoryLimit = options.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
  const maxStackSize = options.maxStackSize ?? DEFAULT_STACK_SIZE;
  const sliceTimeoutMs = options.sliceTimeoutMs ?? DEFAULT_SLICE_TIMEOUT_MS;

  if (signal.aborted) throw toError(signal.reason ?? new Error("工作流已取消"));

  let disposed = false;
  let sliceDeadline = Number.POSITIVE_INFINITY;
  let sliceTimedOut = false;

  const vm = await QuickJS.create({
    wasm: await loadWasmModule(),
    memoryLimit,
    maxStackSize,
    intrinsics: Intrinsics.ALL,
    interruptHandler: () => {
      if (signal.aborted) return true;
      if (Date.now() > sliceDeadline) { sliceTimedOut = true; return true; }
      return false;
    },
  });

  let fatalError: Error | null = null;
  const { promise: fatalPromise, reject: rejectFatal } = Promise.withResolvers<never>();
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
    try { runSlice(() => vm.executePendingJobs()); }
    catch (error) { triggerFatal(new Error(formatSandboxError(error))); }
  };

  const dumpStr = (h?: JSValueHandle): string => (h ? String(vm.dump(h) ?? "") : "");
  const dumpOpt = <T>(h?: JSValueHandle): T | undefined => (h && !h.isUndefined ? (vm.dump(h) as T) : undefined);
  const dumpRaw = (h?: JSValueHandle): unknown => (h && !h.isUndefined ? vm.dump(h) : undefined);

  const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function";

  const bridgePromise = <T>(promise: PromiseLike<T>, toHandle?: (value: T) => JSValueHandle): JSValueHandle => {
    const deferred = vm.newPromise();
    Promise.resolve(promise).then(
      (value) => {
        if (disposed) return;
        try {
          const handle = toHandle ? toHandle(value) : vm.hostToHandle(value);
          try { deferred.resolve(handle); } finally { handle.dispose(); }
        } catch (error) {
          const errHandle = vm.newError(toError(error));
          try { deferred.reject(errHandle); } finally { errHandle.dispose(); }
        }
        pumpJobs();
      },
      (error) => {
        if (disposed) return;
        const errHandle = vm.newError(toError(error));
        try { deferred.reject(errHandle); } finally { errHandle.dispose(); }
        pumpJobs();
      },
    );
    return deferred.handle;
  };

  const bridgeAsync = <T>(run: () => Promise<T>, toHandle?: (value: T) => JSValueHandle): JSValueHandle =>
    bridgePromise(Promise.resolve().then(run), toHandle);

  const mountCustomMethods = (
    target: JSValueHandle,
    prefix: string,
    methods: readonly SandboxCustomMethodBinding[] | undefined,
    opts: {
      ephemeral?: { escape<T extends JSValueHandle>(handle: T): T; bag: JSValueHandle[] };
      guard?: () => void;
    } = {},
  ): void => {
    if (!methods || methods.length === 0) return;
    const namespaces = new Map<string, JSValueHandle>();
    for (const method of methods) {
      const fnName = method.namespace ? `${prefix}.${method.namespace}.${method.name}` : `${prefix}.${method.name}`;
      const impl = (...args: JSValueHandle[]): JSValueHandle => {
        opts.guard?.();
        const dumped = args.map((arg) => (arg.isUndefined ? undefined : vm.dump(arg)));
        const raw = method.invoke(dumped);
        if (isPromiseLike(raw)) return bridgePromise(raw);
        return vm.hostToHandle(raw);
      };
      const fnHandle = opts.ephemeral
        ? opts.ephemeral.escape(vm.newEphemeralFunction(impl))
        : vm.newFunction(fnName, impl);
      if (opts.ephemeral) opts.ephemeral.bag.push(fnHandle);
      if (method.namespace) {
        let nsObj = namespaces.get(method.namespace);
        if (!nsObj) {
          nsObj = vm.newObject();
          namespaces.set(method.namespace, nsObj);
          target.defineProp(method.namespace, nsObj, READONLY_PROP);
        }
        nsObj.defineProp(method.name, fnHandle, READONLY_PROP);
      } else {
        target.defineProp(method.name, fnHandle, READONLY_PROP);
      }
    }
  };

  const awaitVmPromise = async (handle: JSValueHandle, abortSignal?: AbortSignal, abortFallback?: string): Promise<unknown> => {
    let onAbort: (() => void) | undefined;
    try {
      if (!handle.isPromise) return vm.dump(handle);
      vm.markPromiseHandled(handle);
      pumpJobs();
      const racers: Array<Promise<{ value: JSValueHandle } | { error: JSValueHandle }>> = [vm.resolvePromise(handle), fatalPromise];
      if (abortSignal) {
        racers.push(new Promise<never>((_res, rej) => {
          const fail = (): void => rej(toError(abortSignal.reason ?? new Error(abortFallback ?? "已中止")));
          if (abortSignal.aborted) { fail(); return; }
          onAbort = fail;
          abortSignal.addEventListener("abort", fail, { once: true });
        }));
      }
      const settled = await Promise.race(racers);
      if ("error" in settled) {
        try { throw readJsErrorHandle(vm, settled.error); } finally { settled.error.dispose(); }
      }
      try { return vm.dump(settled.value); } finally { settled.value.dispose(); }
    } finally {
      if (abortSignal && onAbort) abortSignal.removeEventListener("abort", onAbort);
      handle.dispose();
    }
  };

  const retainedHandles: JSValueHandle[] = [];

  const buildMemoryStoreObject = (
    store: MemoryStoreHostBindings,
    fnBag: JSValueHandle[],
    guard?: () => void,
  ): JSValueHandle =>
    vm.withScope((scope) => {
      const obj = scope.escape(vm.newObject());
      const readFn = scope.escape(vm.newEphemeralFunction(() => {
        guard?.();
        return vm.newString(store.read());
      }));
      const appendFn = scope.escape(vm.newEphemeralFunction((textHandle?: JSValueHandle) => {
        guard?.();
        return vm.newString(store.append(dumpRaw(textHandle) as string));
      }));
      const writeFn = scope.escape(vm.newEphemeralFunction((textHandle?: JSValueHandle) => {
        guard?.();
        return vm.newString(store.write(dumpRaw(textHandle) as string));
      }));
      const clearFn = scope.escape(vm.newEphemeralFunction(() => {
        guard?.();
        store.clear();
        return vm.undefined;
      }));
      defineReadonly(obj, {
        name: vm.newString(store.name),
        read: readFn,
        append: appendFn,
        write: writeFn,
        clear: clearFn,
      });
      fnBag.push(readFn, appendFn, writeFn, clearFn);
      return obj;
    });

  const buildTaskHandleObject = (handle: SandboxSubagentTaskHandle): JSValueHandle =>
    vm.withScope((scope) => {
      const obj = scope.escape(vm.newObject());
      const waitFn = scope.escape(vm.newEphemeralFunction(() => bridgeAsync(() => handle.wait())));
      const steerFn = scope.escape(vm.newEphemeralFunction((msg?: JSValueHandle) => {
        const message = dumpStr(msg);
        return bridgeAsync(() => handle.steer(message));
      }));
      const stopFn = scope.escape(vm.newEphemeralFunction((reason?: JSValueHandle) => {
        const text = reason && !reason.isUndefined ? String(vm.dump(reason)) : undefined;
        return bridgeAsync(() => handle.stop(text));
      }));
      defineReadonly(obj, {
        runId: vm.newString(handle.runId),
        agent: vm.newString(handle.agent),
        label: handle.label !== undefined ? vm.newString(handle.label) : undefined,
        model: handle.model !== undefined ? vm.newString(handle.model) : undefined,
        wait: waitFn,
        steer: steerFn,
        stop: stopFn,
      });
      retainedHandles.push(waitFn, steerFn, stopFn);
      return obj;
    });

  const buildPhaseObject = (phaseHost: PhaseHostBindings): { obj: JSValueHandle; cleanup: () => void } => {
    const ensureActive = (): void => {
      if (!phaseHost.isActive()) throw new Error(`阶段 ${phaseHost.name} 已结束，不能在阶段外调用其方法`);
    };
    const phaseFns: JSValueHandle[] = [];
    const memoryObj = buildMemoryStoreObject(phaseHost.memory, phaseFns, ensureActive);
    try {
      return vm.withScope((scope) => {
        const obj = scope.escape(vm.newObject());
        const spawnFn = scope.escape(vm.newEphemeralFunction((specHandle?: JSValueHandle) => {
          const spec = (specHandle ? vm.dump(specHandle) : undefined) as SpawnSpecInput;
          return bridgeAsync(async () => { ensureActive(); return await phaseHost.spawn(spec); });
        }));
        const startFn = scope.escape(vm.newEphemeralFunction((specHandle?: JSValueHandle) => {
          const spec = (specHandle ? vm.dump(specHandle) : undefined) as SpawnSpecInput;
          return bridgeAsync(
            async () => { ensureActive(); return await phaseHost.start(spec); },
            buildTaskHandleObject,
          );
        }));
        const spawnAllFn = scope.escape(vm.newEphemeralFunction((specsHandle?: JSValueHandle, optsHandle?: JSValueHandle) => {
          const specs = (specsHandle ? vm.dump(specsHandle) : undefined) as SpawnSpecInput[];
          const opts = dumpOpt<SpawnAllOptionsInput>(optsHandle);
          return bridgeAsync(async () => { ensureActive(); return await phaseHost.spawnAll(specs, opts); });
        }));
        const resumeFn = scope.escape(vm.newEphemeralFunction((runIdHandle?: JSValueHandle, optsHandle?: JSValueHandle) => {
          const runId = dumpStr(runIdHandle);
          const opts = dumpOpt<ResumeInput>(optsHandle);
          return bridgeAsync(async () => { ensureActive(); return await phaseHost.resume(runId, opts); });
        }));
        const startResumeFn = scope.escape(vm.newEphemeralFunction((runIdHandle?: JSValueHandle, optsHandle?: JSValueHandle) => {
          const runId = dumpStr(runIdHandle);
          const opts = dumpOpt<ResumeInput>(optsHandle);
          return bridgeAsync(
            async () => { ensureActive(); return await phaseHost.startResume(runId, opts); },
            buildTaskHandleObject,
          );
        }));
        const askFn = scope.escape(vm.newEphemeralFunction((reqHandle?: JSValueHandle) => {
          const req = (reqHandle ? vm.dump(reqHandle) : undefined) as AskRequestInput;
          return bridgeAsync(async () => { ensureActive(); return await phaseHost.ask(req); });
        }));
        const logFn = scope.escape(vm.newEphemeralFunction((msg?: JSValueHandle, data?: JSValueHandle) => {
          ensureActive();
          phaseHost.log(dumpStr(msg), dumpOpt(data));
          return vm.undefined;
        }));
        phaseFns.push(spawnFn, startFn, spawnAllFn, resumeFn, startResumeFn, askFn, logFn);
        defineReadonly(obj, {
          name: vm.newString(phaseHost.name),
          key: vm.newString(phaseHost.key),
          index: vm.newNumber(phaseHost.index),
          previousRuns: vm.hostToHandle(phaseHost.previousRuns),
          memory: memoryObj,
          spawn: spawnFn,
          start: startFn,
          spawnAll: spawnAllFn,
          resume: resumeFn,
          startResume: startResumeFn,
          ask: askFn,
          log: logFn,
        });
        mountCustomMethods(obj, "p", phaseHost.customMethods, {
          ephemeral: { escape: (h) => scope.escape(h), bag: phaseFns },
          guard: ensureActive,
        });
        return {
          obj,
          cleanup: () => { if (!disposed) for (const fn of phaseFns) fn.dispose(); },
        };
      });
    } finally {
      memoryObj.dispose();
    }
  };

  const onAbort = (): void => triggerFatal(toError(signal.reason ?? new Error("工作流已取消")));
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    vm.withScope(() => {
      const memoryObj = vm.newObject();
      defineReadonly(memoryObj, {
        read: vm.newFunction("wf.memory.read", () => vm.newString(host.memory.read())),
        append: vm.newFunction("wf.memory.append", (textHandle?: JSValueHandle) =>
          vm.newString(host.memory.append(dumpRaw(textHandle) as string)),
        ),
        write: vm.newFunction("wf.memory.write", (textHandle?: JSValueHandle) =>
          vm.newString(host.memory.write(dumpRaw(textHandle) as string)),
        ),
        clear: vm.newFunction("wf.memory.clear", () => { host.memory.clear(); return vm.undefined; }),
        use: vm.newFunction("wf.memory.use", (nameHandle?: JSValueHandle) =>
          buildMemoryStoreObject(host.memory.use(dumpRaw(nameHandle) as string), retainedHandles),
        ),
        store: vm.newFunction("wf.memory.store", (nameHandle?: JSValueHandle) =>
          buildMemoryStoreObject(host.memory.store(dumpRaw(nameHandle) as string), retainedHandles),
        ),
        stores: vm.newFunction("wf.memory.stores", () => vm.hostToHandle(host.memory.stores())),
      });
      const defineGetter = runSlice(() => vm.evalCode(
        "(obj, key, getter) => Object.defineProperty(obj, key, { get: getter, enumerable: true, configurable: false })",
        "memory.js",
        EvalFlags.STRICT,
      ));
      runSlice(() => vm.callFunction(
        defineGetter,
        vm.undefined,
        memoryObj,
        vm.newString("name"),
        vm.newFunction("wf.memory.name", () => vm.newString(host.memory.currentName())),
      ));

      const wfObj = vm.newObject();
      defineReadonly(wfObj, {
        id: vm.newString(host.id),
        name: vm.newString(host.name),
        input: vm.hostToHandle(host.input === undefined ? null : host.input),
        model: host.model === null ? vm.null : vm.newString(host.model),
        memory: memoryObj,
        agents: vm.newFunction("wf.agents", () => bridgeAsync(() => host.agents())),
        phase: vm.newFunction("wf.phase", (...args: JSValueHandle[]) => {
          const name = args[0]?.isString ? args[0].toString() : dumpStr(args[0]);
          const phaseOptions = args.length >= 3 ? dumpOpt<PhaseOptionsInput>(args[1]) : undefined;
          const fnHandle = args.length === 2 ? args[1] : args.length >= 3 ? args[2] : undefined;
          if (!fnHandle?.isFunction) {
            return bridgeAsync(async () => { throw new Error("wf.phase 需要提供异步回调函数：wf.phase(name, [options], fn)"); });
          }
          const fnDup = fnHandle.dup();
          return bridgeAsync(async () => {
            try {
              return await host.runPhase(name, phaseOptions, async (phaseHost) => {
                if (disposed) throw new Error("工作流沙箱已释放");
                const { obj: phaseObj, cleanup } = buildPhaseObject(phaseHost);
                try {
                  let callResult: JSValueHandle;
                  try { callResult = runSlice(() => vm.callFunction(fnDup, vm.undefined, phaseObj)); }
                  finally { phaseObj.dispose(); }
                  return await awaitVmPromise(callResult, phaseHost.signal, `阶段 ${phaseHost.name} 已中止`);
                } finally {
                  cleanup();
                }
              });
            } finally {
              if (!disposed) fnDup.dispose();
            }
          });
        }),
        ask: vm.newFunction("wf.ask", (reqHandle?: JSValueHandle) => {
          const req = (reqHandle ? vm.dump(reqHandle) : undefined) as AskRequestInput;
          return bridgeAsync(() => host.ask(req));
        }),
        parseJson: vm.newFunction("wf.parseJson", (text?: JSValueHandle) => vm.hostToHandle(host.parseJson(dumpStr(text)))),
        truncate: vm.newFunction("wf.truncate", (text?: JSValueHandle, max?: JSValueHandle) =>
          vm.newString(host.truncate(dumpStr(text), max ? Number(vm.dump(max)) : 4000)),
        ),
        readArtifact: vm.newFunction("wf.readArtifact", (pathHandle?: JSValueHandle, optsHandle?: JSValueHandle) => {
          const artifactPath = dumpStr(pathHandle);
          const opts = dumpOpt<{ offset?: number; maxBytes?: number }>(optsHandle);
          return bridgeAsync(() => host.readArtifact(artifactPath, opts));
        }),
        sleep: vm.newFunction("wf.sleep", (msHandle?: JSValueHandle) => {
          const ms = msHandle ? Number(vm.dump(msHandle)) : 0;
          return bridgeAsync(() => host.sleep(ms));
        }),
        log: vm.newFunction("wf.log", (msg?: JSValueHandle, data?: JSValueHandle) => {
          host.log("info", dumpStr(msg), dumpOpt(data));
          return vm.undefined;
        }),
      });
      mountCustomMethods(wfObj, "wf", host.customMethods);
      vm.defineProp(vm.global, "wf", wfObj, READONLY_PROP);

      const consoleObj = vm.newObject();
      defineReadonly(consoleObj, {
        log: vm.newFunction("console.log", (...args) => { host.log("info", formatConsoleArgs(vm, args)); return vm.undefined; }),
        warn: vm.newFunction("console.warn", (...args) => { host.log("warn", formatConsoleArgs(vm, args)); return vm.undefined; }),
        error: vm.newFunction("console.error", (...args) => { host.log("error", formatConsoleArgs(vm, args)); return vm.undefined; }),
      });
      vm.defineProp(vm.global, "console", consoleObj, READONLY_PROP);

      // 禁用脚本内部的 eval() 与 Function/AsyncFunction/GeneratorFunction/AsyncGeneratorFunction 构造函数。
      runSlice(() => vm.evalCode(LOCKDOWN_SCRIPT, "lockdown.js", EvalFlags.STRICT));
    });

    const evalResult = runSlice(() => vm.evalCode(wrapWorkflowScript(script), "workflow.js", EvalFlags.STRICT));
    return await awaitVmPromise(evalResult);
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
