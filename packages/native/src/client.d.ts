import type { BuiltinRpcMethod, BuiltinRpcParams, EngineCapabilitiesRpcResult } from './index.js';

export interface RpcFrame {
  frame: number;
  rendererFrame: number;
  simTick: number;
  simTime: number;
  drawTick: number | null;
}
export interface SourceStatus {
  status: 'match' | 'changed' | 'unknown';
  sourceRoot?: string;
  plan: {
    action: 'none' | 'inspect' | 'reload' | 'restart';
    reload: Array<{ kind: 'module' | 'material'; path: string }>;
    restartOnly: string[];
  };
  entry?: string;
  checked?: number;
  scope?: string;
  reason?: string;
  differences?: Array<{ file: string; kind: 'entry' | 'import' | 'module' | 'material'; reason: string; action: 'reload' | 'restart' | 'inspect' }>;
  hot?: Array<{ file: string; kind: 'module' | 'material'; version: number }>;
}
interface RpcResults {
  'engine.capabilities': EngineCapabilitiesRpcResult;
  'engine.step': { stepped: number; rendered: number; before: RpcFrame; after: RpcFrame };
  'engine.status': RpcFrame & {
    pid: number; sessionId: string; name: string; ready: boolean; phase: string; headless: boolean;
    halted: boolean; aiPaused: boolean; width: number; height: number; errors: number;
    lastError: string | null; root?: string; sources?: SourceStatus;
    lastSwap: { kind: string; file: string; ms?: number; version?: number; replaced?: number } | null;
    [key: string]: unknown;
  };
  'input.sequence': RpcFrame & { executed: number; frames: number; rendered: number; held: { keys: string[]; buttons: number[] } };
  'game.checkpoint': { checkpoint: string; slot: string; saved: boolean; providers: string[] };
  'game.restore': { checkpoint: string; slot: string; loaded: boolean; providers: string[] };
  'game.save': { slot: string; saved: boolean; providers: string[] };
  'game.load': { slot: string; loaded: boolean; providers: string[] };
}
type Method = BuiltinRpcMethod | (string & {});
type Params<M extends string> = M extends BuiltinRpcMethod ? BuiltinRpcParams[M] : Record<string, any>;
type Options = { timeoutMs?: number; meta?: boolean; view?: Record<string, any> };
type Args<M extends string, O> = {} extends Params<M> ? [params?: Params<M>, opts?: O] : [params: Params<M>, opts?: O];
type Value<M extends string, O> = O extends { view: object } ? any : M extends keyof RpcResults ? RpcResults[M] : any;
type Reply<M extends string, O> = O extends { meta: true }
  ? { ok: true; id: string | number; value: Value<M, O>; frame: RpcFrame; startedFrame: number } : Value<M, O>;
type BatchCall<M extends string> = { method: M; id?: string | number; view?: Record<string, any> } &
  ({} extends Params<M> ? { params?: Params<M> } : { params: Params<M> });

export interface NativeClient {
  readonly pid: number;
  readonly origin: string;
  reconnect(opts?: Record<string, any>): any;
  /** Literal built-in names select registered parameters. Extensions and names read at runtime remain open. */
  call<const M extends Method, const O extends Options = {}>(method: M, ...args: Args<NoInfer<M>, O>): Promise<Reply<M, O>>;
  batch<const M extends readonly string[]>(calls: { [K in keyof M]: BatchCall<M[K]> }, opts?: { stopOnError?: boolean; timeoutMs?: number }): Promise<any[]>;
  ping(): Promise<any>;
}

// Live devBridge RPC client (connect to a running `dev: true` native process for capture.frame, capture.diagnose, capture.debugViews, profiler.*, scene.*, entity.*, engine.reload)
export declare function connect(opts?: { root?: string; pid?: number; name?: string; sessionId?: string; timeoutMs?: number }): Promise<NativeClient>;
export declare function waitForSession(opts?: { root?: string; pid?: number; name?: string; sessionId?: string }, waitOpts?: { timeoutMs?: number; pollMs?: number; child?: any }): Promise<any>;
export declare function listSessions(root?: string): any[];
export declare function resolveSession(opts?: { root?: string; pid?: number; name?: string; sessionId?: string }): any;
export declare const NativeClient: new (session: any, opts?: { timeoutMs?: number; root?: string }) => NativeClient;

