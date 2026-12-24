import { chmodSync, chownSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { z } from "zod";
import { INVALID_PARAMS, RpcError } from "../../packages/protocol/index.mjs";
import type { PinoLogger } from "./log.ts";

export {
  APP_ERROR,
  INVALID_PARAMS,
  JsonRpcConnection,
  METHOD_NOT_FOUND,
  RpcError,
  createLineReader,
  type NotificationHandler,
  type RequestHandler,
} from "../../packages/protocol/index.mjs";

export const nonEmptyString = z.string().min(1);

export function parseParams<T extends z.ZodType>(schema: T, params: unknown): z.infer<T> {
  const result = schema.safeParse(params ?? {});
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new RpcError(INVALID_PARAMS, `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`);
  }
  return result.data;
}

export async function listenUnix(server: Server, path: string, mode: number, gid?: number): Promise<void> {
  try {
    const st = lstatSync(path);
    if (!st.isSocket()) throw new Error(`${path} exists and is not a socket`);
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const previous = process.umask(0o777 & ~mode);
    try {
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(previous);
    }
  });
  chmodSync(path, mode);
  if (gid !== undefined) chownSync(path, process.getuid!(), gid);
}

export function closeServer(server: Server): Promise<void> {
  return server.listening ? new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))) : Promise.resolve();
}

export class UnixServer {
  private readonly server: Server;

  constructor(
    private readonly name: string,
    private readonly path: string,
    private readonly mode: number,
    private readonly logger: PinoLogger,
    onSocket: (socket: Socket) => void,
    private readonly gid?: number,
  ) {
    this.server = createServer(onSocket);
  }

  async listen(): Promise<void> {
    await listenUnix(this.server, this.path, this.mode, this.gid);
    this.logger.info({ socket: this.path }, `${this.name} listening`);
  }

  async close(beforeClose: () => void): Promise<void> {
    beforeClose();
    await closeServer(this.server);
  }
}
