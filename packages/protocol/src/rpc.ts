import type {
  AgentEvent,
  AiConfigureInput,
  AiState,
  McpState,
  AgentSessionInfo,
  ContainerStatus,
  EditProposal,
  ExecResult,
  Flow,
  Graph,
  GraphNode,
  JudgedCall,
  LinkSuggestion,
  NodeRole,
  NodeDetail,
  ProjectInfo,
  ProjectSettings,
  ProviderId,
  ProviderInfo,
  RuntimeEdgeStats,
  RuntimeNodeStats,
  Summary,
} from './types.js';

/** Every request the daemon answers: params in, result out. */
export interface Methods {
  'daemon.info': { params: {}; result: { version: string; ai: AiState; mcp: McpState; containerRuntime: string | null; host: string; port: number } };

  /** external MCP access (your own Claude Code / Codex); independent of the AI switch */
  'mcp.setEnabled': { params: { enabled: boolean }; result: McpState };
  /**
   * A short-lived, single-use link into the web UI: "/#k=<code>&project=…&node=…".
   * The client prepends the base URL it uses (local, or an SSH tunnel). The web
   * app trades the code for the token, so links on screen never show the token.
   */
  'web.link': { params: { projectId?: string; nodeId?: string; flow?: 'down' | 'up' }; result: { path: string } };

  /** AI setup and switch. None of these run a model except ai.test. */
  'ai.get': { params: {}; result: AiState };
  /** look for the claude / codex CLIs (only when asked: used by onboarding) */
  'ai.detect': { params: {}; result: ProviderInfo[] };
  'ai.configure': { params: AiConfigureInput; result: AiState };
  'ai.setEnabled': { params: { enabled: boolean }; result: AiState };
  /** one tiny completion to check a provider works (costs a few tokens) */
  'ai.test': { params: { provider: ProviderId }; result: { ok: boolean; message: string } };
  /** check the Jev key: lists the account's models, costs nothing */
  'ai.testJudge': { params: {}; result: { ok: boolean; message: string } };
  /** ambiguous calls in a project with Jev's pick, for evaluating call resolution (scripts/jev-eval.mjs) */
  'judge.calls': { params: { projectId: string }; result: JudgedCall[] };
  /** Jev's role for each judged node */
  'judge.roles': { params: { projectId: string }; result: Record<string, NodeRole> };
  /** runtime links Jev suggests (accept one with graph.annotate) */
  'judge.suggestions': { params: { projectId: string }; result: LinkSuggestion[] };
  'judge.dismiss': { params: { projectId: string; key: string }; result: { ok: true } };

  'projects.list': { params: {}; result: ProjectInfo[] };
  'projects.add': { params: { root: string; name?: string }; result: ProjectInfo };
  'projects.remove': { params: { projectId: string }; result: { ok: true } };
  'projects.update': { params: { projectId: string; settings: Partial<ProjectSettings> }; result: ProjectInfo };

  'index.rebuild': { params: { projectId: string }; result: { ok: true } };
  'graph.get': { params: { projectId: string }; result: Graph };
  'graph.search': { params: { projectId: string; query: string; limit?: number }; result: GraphNode[] };
  /** search that understands a phrase ("where are users saved"): Jev re-ranks the candidates while it is on; otherwise plain search */
  'graph.smartSearch': { params: { projectId: string; query: string; limit?: number }; result: { nodes: GraphNode[]; ranked: boolean; scores?: Record<string, number> } };
  'node.inspect': { params: { projectId: string; nodeId: string }; result: NodeDetail };
  'node.summarize': { params: { projectId: string; nodeId: string; provider?: ProviderId; force?: boolean }; result: Summary };
  'flow.trace': { params: { projectId: string; nodeId: string; direction?: 'down' | 'up'; depth?: number }; result: Flow };
  /** a person adds a link the static analysis can't see (always allowed, no AI involved) */
  'graph.annotate': { params: { projectId: string; from: string; to: string; label: string }; result: { ok: true } };
  'graph.unannotate': { params: { projectId: string; from: string; to: string }; result: { ok: boolean } };

  'file.read': { params: { projectId: string; path: string }; result: { path: string; content: string; hash: string } };
  'file.write': { params: { projectId: string; path: string; content: string; baseHash?: string }; result: { hash: string } };

  'agent.start': { params: { projectId: string; provider?: ProviderId; title?: string }; result: AgentSessionInfo };
  'agent.send': { params: { sessionId: string; text: string; focusNodeIds?: string[] }; result: { ok: true } };
  'agent.interrupt': { params: { sessionId: string }; result: { ok: true } };
  'agent.list': { params: { projectId: string }; result: AgentSessionInfo[] };
  'agent.get': { params: { sessionId: string }; result: AgentSessionInfo };
  'agent.close': { params: { sessionId: string }; result: { ok: true } };

  'edits.list': { params: { projectId: string; status?: EditProposal['status'] }; result: EditProposal[] };
  'edits.approve': { params: { editId: string }; result: EditProposal };
  'edits.reject': { params: { editId: string }; result: EditProposal };
  /** ask Jev to review a proposed diff (again) */
  'edits.review': { params: { editId: string }; result: EditProposal };

  'container.status': { params: { projectId: string }; result: ContainerStatus };
  'container.start': { params: { projectId: string }; result: ContainerStatus };
  'container.stop': { params: { projectId: string; remove?: boolean }; result: ContainerStatus };
  'container.exec': { params: { projectId: string; command: string; timeoutMs?: number }; result: ExecResult };
  'container.runApp': { params: { projectId: string }; result: ContainerStatus };
  'container.stopApp': { params: { projectId: string }; result: ContainerStatus };
  'container.logs': { params: { projectId: string; lines?: number }; result: { text: string } };

  'runtime.get': { params: { projectId: string }; result: { nodes: Record<string, RuntimeNodeStats>; edges: RuntimeEdgeStats[]; ingestUrl: string } };
  'runtime.clear': { params: { projectId: string }; result: { ok: true } };
}

/** Server → client pushes. */
export interface Notifications {
  'ai.updated': AiState;
  'mcp.updated': McpState;
  'project.updated': ProjectInfo;
  'index.updated': { projectId: string; indexedAt: number };
  'agent.event': { sessionId: string; projectId: string; event: AgentEvent };
  'agent.session': AgentSessionInfo;
  'edits.updated': EditProposal;
  'container.updated': { projectId: string; status: ContainerStatus };
  'runtime.updated': { projectId: string };
}

export type MethodName = keyof Methods;
export type NotificationName = keyof Notifications;

export interface RpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface RpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}
