#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  callMcpTool,
  listMcpTools,
  UnknownMcpToolError,
  type McpToolCallResult,
  type McpToolDefinition,
} from './mcp-tools.js';

type JsonRpcId = string | number | null;

export type McpServerOptions = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  listTools?: () => McpToolDefinition[];
  callTool?: (name: string, args: unknown) => Promise<McpToolCallResult>;
};

export type McpServerHandle = {
  done: Promise<void>;
};

const SERVER_NAME = 'maps-reactive-crawler';
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

const SERVER_VERSION: string = (() => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
  return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
})();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' || typeof value === 'number';
}

type GuardedWritableStream = NodeJS.WritableStream & {
  destroyed?: boolean;
  writableEnded?: boolean;
};

export function createMcpServer(options: McpServerOptions = {}): McpServerHandle {
  const input: NodeJS.ReadableStream = options.input ?? process.stdin;
  const output: GuardedWritableStream = options.output ?? process.stdout;
  const listTools = options.listTools ?? listMcpTools;
  const callTool = options.callTool ?? ((name: string, args: unknown) => callMcpTool(name, args));

  let initialized = false;
  let buffer = '';
  let outputBroken = false;
  const inFlight = new Set<Promise<void>>();

  output.on('error', () => {
    outputBroken = true;
  });

  const send = (payload: Record<string, unknown>): void => {
    if (outputBroken || output.destroyed === true || output.writableEnded === true) return;
    output.write(`${JSON.stringify(payload)}\n`);
  };
  const sendResult = (id: JsonRpcId, result: unknown): void => send({ jsonrpc: '2.0', id, result });
  const sendError = (id: JsonRpcId, code: number, message: string): void =>
    send({ jsonrpc: '2.0', id, error: { code, message } });

  const handleLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) return;

    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }

    if (!isPlainRecord(msg)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    if (hasId && !isValidId(msg.id)) {
      sendError(null, -32600, 'Invalid Request');
      return;
    }

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.method.length === 0) {
      sendError(hasId ? (msg.id as JsonRpcId) : null, -32600, 'Invalid Request');
      return;
    }

    if (!hasId) return;

    const id = msg.id as JsonRpcId;
    switch (msg.method) {
      case 'ping':
        sendResult(id, {});
        return;

      case 'initialize': {
        if (msg.params !== undefined && !isPlainRecord(msg.params)) {
          sendError(id, -32602, 'Invalid params');
          return;
        }
        const requested =
          isPlainRecord(msg.params) && typeof msg.params.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : undefined;
        const protocolVersion =
          requested && SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
        initialized = true;
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        return;
      }

      case 'tools/list':
        if (!initialized) {
          sendError(id, -32002, 'Server not initialized');
          return;
        }
        sendResult(id, { tools: listTools() });
        return;

      case 'tools/call': {
        if (!initialized) {
          sendError(id, -32002, 'Server not initialized');
          return;
        }
        if (!isPlainRecord(msg.params) || typeof msg.params.name !== 'string' || msg.params.name.length === 0) {
          sendError(id, -32602, 'Invalid params');
          return;
        }
        const rawArgs = msg.params.arguments;
        if (rawArgs !== undefined && !isPlainRecord(rawArgs)) {
          sendError(id, -32602, 'Invalid params: arguments must be a JSON object');
          return;
        }
        try {
          const result = await callTool(msg.params.name, rawArgs ?? {});
          sendResult(id, result);
        } catch (error) {
          if (error instanceof UnknownMcpToolError) {
            sendError(id, -32602, error.message);
          } else {
            sendError(id, -32603, 'Internal error');
          }
        }
        return;
      }

      default:
        sendError(id, -32601, `Method not found: ${msg.method}`);
    }
  };

  const dispatchLine = (line: string): void => {
    const task = handleLine(line)
      .catch(() => {
        // Prevent unhandled promise rejections if listTools() or output.write() throws unexpectedly.
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  input.setEncoding('utf8');
  const done = new Promise<void>(resolve => {
    input.on('data', (chunk: string | Buffer) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        dispatchLine(line);
      }
    });

    input.once('end', () => {
      if (buffer.trim().length > 0) {
        const trailing = buffer;
        buffer = '';
        dispatchLine(trailing);
      }
      void Promise.allSettled(inFlight).then(() => resolve());
    });
  });

  return { done };
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const server = createMcpServer({ input: process.stdin, output: process.stdout });
  void server.done.then(() => {
    process.exitCode = 0;
  });
}
