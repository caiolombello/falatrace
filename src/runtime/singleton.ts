import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { isAbsolute, join } from "node:path";

export type SingletonLease = {
  release(): Promise<void>;
};

const leaseName = (name: string): string => {
  if (!/^[a-z0-9-]{1,64}$/.test(name)) throw new Error("Invalid singleton name");
  // Only the guarded offline preload sets this in-process QA namespace.
  // Ordinary installed processes retain their original socket names.
  const qaNamespace = (globalThis as any)[Symbol.for("falatrace.qa.socket-namespace")];
  if (typeof qaNamespace === "string" && /^[a-f0-9]{12}$/.test(qaNamespace)) {
    name = `qa-${qaNamespace}-${createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
  }
  return name;
};

const socketName = (name: string): string => {
  const userId = typeof process.getuid === "function" ? process.getuid() : "user";
  return `\0recording-cli-${userId}-${leaseName(name)}`;
};

/**
 * macOS has no abstract sockets, so a lease there is an exclusive flock taken when the lock file is
 * opened (O_EXLOCK). Like the socket, the kernel drops it when the holder exits, however it exits,
 * and a child process does not inherit it. The files live in the per-user cache directory the system
 * hands out (0700, never cleaned automatically): like the socket namespace, it does not depend on
 * HOME or any other variable, and taking a lease leaves nothing in the user's own folders.
 */
const O_SHLOCK = 0x10;
const O_EXLOCK = 0x20;
const FILE_LOCKS = process.platform === "darwin";
const LOCK_ATTEMPTS = 3;

let lockDirectory: string | undefined;

const userLockDirectory = (): string => {
  if (lockDirectory) return lockDirectory;
  const base = execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8", timeout: 5_000 }).trim();
  if (!isAbsolute(base)) throw new Error("Per-user lock directory unavailable");
  const directory = join(base, "recording-cli-locks");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("Per-user lock directory is not private");
  }
  lockDirectory = directory;
  return directory;
};

const lockPath = (name: string): string => join(userLockDirectory(), `${leaseName(name)}.lock`);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const acquireFileLock = async (name: string): Promise<SingletonLease> => {
  const path = lockPath(name);
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    let descriptor: number;
    try {
      descriptor = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      // A holder keeps the lock; isSingletonHeld only touches it for an instant. Wait that instant out.
      await pause(10);
      continue;
    }
    // A holder that released between our open and our lock removed the file: this lock is on a file
    // nobody else can reach, so take the lease again on the current one.
    const current = (() => { try { return statSync(path).ino; } catch { return undefined; } })();
    if (current !== fstatSync(descriptor).ino) { closeSync(descriptor); continue; }
    let released = false;
    return {
      async release(): Promise<void> {
        if (released) return;
        released = true;
        // Removed while still locked, so the folder does not keep one file per job forever.
        try { unlinkSync(path); } catch { /* already gone */ }
        closeSync(descriptor);
      }
    };
  }
  throw new Error(`${name} is already running`);
};

const isFileLockHeld = (name: string): boolean => {
  try {
    closeSync(openSync(lockPath(name), constants.O_RDONLY | constants.O_NONBLOCK | O_SHLOCK));
    return false;
  } catch (error) {
    // Unexpected errors count as held, as with the socket.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
};

const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
  });

export const acquireSingleton = async (name: string): Promise<SingletonLease> => {
  if (FILE_LOCKS) return acquireFileLock(name);
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      if (err.code === "EADDRINUSE") {
        reject(new Error(`${name} is already running`));
      } else {
        reject(err);
      }
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketName(name));
  });

  let released = false;
  return {
    async release(): Promise<void> {
      if (released) return;
      released = true;
      await closeServer(server);
    }
  };
};

/** Whether another process holds `name`, checked by connecting as a client: it never
 * takes the lease, so it cannot make a concurrent acquirer fail. Unexpected errors count as held. */
export const isSingletonHeld = (name: string, timeoutMs = 2_000): Promise<boolean> =>
  FILE_LOCKS ? Promise.resolve(isFileLockHeld(name)) : new Promise((resolve) => {
    const socket = connect(socketName(name));
    const done = (held: boolean): void => { clearTimeout(timer); socket.destroy(); resolve(held); };
    const timer = setTimeout(() => done(true), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", (err: NodeJS.ErrnoException) => done(err.code !== "ECONNREFUSED" && err.code !== "ENOENT"));
  });
