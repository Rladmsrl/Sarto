// Fleet Commander & Digital Twin MCP tool suite, exposed exclusively to Bot main sessions.
// Ordinary user sessions and derived child sessions never see these tools (enforcing hop = 1).

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { isValidBotAgent, type BotRequestAnswer, type BotWatchTrigger } from '@shared/bots'
import type { FormValues, QuestionAnswer, SessionStatus } from '@shared/thread'
import { HostError } from '../errors'
import type { Caller } from '../mcp-common'
import type { BotManager } from './manager'

const MAX_REPLY_CHARS = 16_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ok(data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  }
}

function fail(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  }
}

export const BOT_ADMIN_TOOLS: Tool[] = [
  {
    name: 'list_targets',
    title: 'List computers, projects and agents',
    description:
      'Lists this computer and all paired remote computers with their online status, projects ' +
      '(including canonical gitRemoteFingerprint and current branch for cross-machine matching), ' +
      'available agents/models, and active working session counts.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_sessions',
    title: 'List sessions across computers',
    description:
      'Lists sessions on one computer or across all online computers (host="*"). ' +
      'Purely read-only; never touches any session prompt cache.',
    inputSchema: {
      type: 'object',
      properties: {
        host: {
          type: 'string',
          description:
            'Host id or name from list_targets, "*" for all online hosts; omit for local.',
        },
        project: {
          type: 'string',
          description: 'Optional project path or folder name filter; "*" for all projects.',
        },
        status: {
          type: 'string',
          enum: [
            'starting',
            'auth_required',
            'ready',
            'running',
            'awaiting_permission',
            'failed',
            'closed',
          ],
          description: 'Optional session status filter.',
        },
        include_archived: {
          type: 'boolean',
          description: 'Include archived sessions (default false).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'get_session',
    title: 'Inspect session details and latest reply',
    description:
      'Reads one session status, branch, model, pending permission/question requests, and latest ' +
      'reply on a local or remote computer without disturbing its prompt cache.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id from list_sessions.' },
        host: { type: 'string', description: 'Host id or name; omit for local.' },
        reply_offset: {
          type: 'integer',
          minimum: 0,
          description: 'Start char offset in last_reply.',
        },
        reply_limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_REPLY_CHARS,
          description: 'Max chars of last_reply to return.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'session_history',
    title: 'Read session conversation history',
    description: 'Reads paginated turns from a local or remote session without touching its cache.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id from list_sessions.' },
        host: { type: 'string', description: 'Host id or name; omit for local.' },
        before: {
          type: 'integer',
          minimum: 1,
          description: 'Read turns before this 1-based turn number.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Max turns to return (default 5).',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'watch_session',
    title: 'Watch a session (event-driven, zero polling)',
    description:
      'Subscribes to an existing running or idle session on any computer. Sarto wakes you ' +
      'automatically on turn_end and (when proxy=true) routes pending permissions/questions to you. ' +
      'keep_warm=true pauses idle release to preserve the target session KV prompt cache. ' +
      'After calling watch_session, end your turn instead of polling.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Session id to watch.' },
        host: { type: 'string', description: 'Host id or name; omit for local.' },
        on: {
          type: 'string',
          enum: ['turn_end', 'settled'],
          description: 'Wake trigger (default "turn_end").',
        },
        proxy: {
          type: 'boolean',
          description:
            'Route pending questions/plans/permissions to this Bot as owner proxy (default true).',
        },
        keep_warm: {
          type: 'boolean',
          description:
            'Keep the target session agent alive while watched to preserve KV cache (default true).',
        },
        one_shot: {
          type: 'boolean',
          description: 'Automatically stop watching after the next turn completes (default false).',
        },
        note: {
          type: 'string',
          description: 'Short note describing the planned follow-up action.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'unwatch_session',
    title: 'Stop watching a session',
    description: 'Removes a watch by watch id or session id and releases its keep-warm lease.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Watch id or watched session id.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'start_session',
    title: 'Start a session on any computer',
    description:
      'Starts a new session on this computer or a paired remote computer in a specific project ' +
      'with a chosen agent, model, effort, and optional isolated Git worktree. ' +
      'Pass worktree: { base: "origin/<branch>", fetch_remote: true } to fetch and isolate a remote ' +
      'branch without touching the target machine main checkout. Automatically watches and wakes you on completion when report=true (default).',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Target host id or name; omit for local.' },
        project: {
          type: ['string', 'null'],
          description: 'Project absolute path on target host, or null for scratch folder.',
        },
        agent: {
          type: 'string',
          description: 'Agent id from list_targets; defaults to Bot agent.',
        },
        model: { type: 'string', description: 'Model id from list_targets.' },
        effort: { type: 'string', description: 'Effort level from list_targets.' },
        mode: { type: 'string', description: 'Optional permission mode id.' },
        title: { type: 'string', description: 'Short session title.' },
        prompt: { type: 'string', description: 'First prompt for the new session.' },
        worktree: {
          oneOf: [
            { type: 'boolean' },
            {
              type: 'object',
              properties: {
                base: {
                  type: 'string',
                  description: 'Git ref to branch from (e.g. "HEAD" or "origin/feat-x").',
                },
                branch: { type: 'string', description: 'Optional new branch name.' },
                fetch_remote: {
                  type: 'boolean',
                  description:
                    'Run git fetch --prune before resolving base (ideal for cross-machine handoff).',
                },
              },
              additionalProperties: false,
            },
          ],
          description: 'Create an isolated git worktree for the new session.',
        },
        report: {
          type: 'boolean',
          description: 'Auto-watch and wake Bot when turn ends (default true).',
        },
        proxy: {
          type: 'boolean',
          description: 'Proxy pending requests of the new session (default true).',
        },
        keep_warm: {
          type: 'boolean',
          description: 'Keep the new session warm while watched (default true).',
        },
        note: { type: 'string', description: 'Optional orchestration step note.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'send_message',
    title: 'Send message to an existing session (preserves KV cache)',
    description:
      'Sends a follow-up prompt directly into any existing local or remote session without ' +
      'restarting it or altering its system prompt/tools/mode, preserving its KV prompt cache. ' +
      'Queues if busy (or steers with now=true). Automatically watches and wakes you when report=true (default).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Target session id.' },
        host: { type: 'string', description: 'Target host id or name; omit for local.' },
        text: { type: 'string', description: 'Prompt text to send.' },
        now: {
          type: 'boolean',
          description: 'Steer/interrupt if busy; false queues (default false).',
        },
        report: { type: 'boolean', description: 'Watch and wake Bot on turn end (default true).' },
        proxy: {
          type: 'boolean',
          description: 'Proxy pending requests during the turn (default true).',
        },
        keep_warm: {
          type: 'boolean',
          description: 'Keep target session warm while watched (default true).',
        },
        note: { type: 'string', description: 'Optional orchestration step note.' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'stop_session',
    title: 'Stop a running session',
    description: 'Cancels the active turn and clears pending queue on a local or remote session.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Target session id.' },
        host: { type: 'string', description: 'Target host id or name; omit for local.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'git_inspect',
    title: 'Inspect Git status and remote fingerprint on any computer',
    description:
      'Fast read-only Git inspection (current branch, HEAD SHA, dirty state, remotes, canonical ' +
      'gitRemoteFingerprint, last 5 commits) without starting an agent session.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Absolute path to repository on target host.' },
        host: { type: 'string', description: 'Target host id or name; omit for local.' },
      },
      required: ['project'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'answer_session_request',
    title: 'Answer a pending question, plan, or permission as Owner Proxy',
    description:
      'Responds to a pending request in a watched local or remote session on behalf of the owner ' +
      '(in-place, preserving KV cache). Enforced by host-side proxyPolicy: never allows permanent ' +
      'allow_always, and rejects risky commands under safe_auto — call escalate_session_request instead.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id.' },
        request_id: { type: 'string', description: 'Pending request id.' },
        host: { type: 'string', description: 'Target host id or name; omit for local.' },
        option_id: {
          type: 'string',
          description: 'Option id (e.g. allow_once, reject_once, plan option).',
        },
        note: {
          type: 'string',
          description: 'Optional steering note if the chosen option accepts one.',
        },
        answers: {
          type: 'array',
          description: 'Answers for a pending question request.',
          items: {
            type: 'object',
            properties: {
              question: { type: 'integer', minimum: 0 },
              choices: { type: 'array', items: { type: 'integer', minimum: 0 } },
              text: { type: 'string' },
            },
            required: ['question', 'choices'],
            additionalProperties: false,
          },
        },
        values: {
          type: 'object',
          description: 'Form field values for an MCP form elicitation.',
        },
        reason: {
          type: 'string',
          description:
            'Brief rationale recorded on the session audit card explaining why you answered this way.',
        },
      },
      required: ['session_id', 'request_id'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'escalate_session_request',
    title: 'Escalate a pending session request to the human owner',
    description:
      'Escalates a pending question, plan, or risky permission request to the owner with a concise ' +
      'summary and recommendation, surfacing an interactive approval card in Sarto Mac & iOS.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id.' },
        request_id: { type: 'string', description: 'Pending request id.' },
        host: { type: 'string', description: 'Target host id or name; omit for local.' },
        summary: {
          type: 'string',
          description:
            'One or two sentences explaining what is being asked and why it needs the owner.',
        },
        recommendation: { type: 'string', description: 'Optional suggested option or answer.' },
      },
      required: ['session_id', 'request_id', 'summary'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'update_bot_memory',
    title: 'Record an owner preference or fleet note in MEMORY.md',
    description:
      'Appends a standing owner preference, standard answer rule, or machine role note into this ' +
      'Bot persistent MEMORY.md file.',
    inputSchema: {
      type: 'object',
      properties: {
        entry: {
          type: 'string',
          description: 'One concise preference/rule line to append to MEMORY.md.',
        },
      },
      required: ['entry'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
]

const BOT_ADMIN_TOOL_NAMES = new Set(BOT_ADMIN_TOOLS.map((tool) => tool.name))

export function isBotAdminToolName(name: string): boolean {
  return BOT_ADMIN_TOOL_NAMES.has(name)
}

export class BotAdminTools {
  constructor(private readonly bots: BotManager) {}

  async call(name: string, args: unknown, caller: Caller): Promise<CallToolResult> {
    const botId = this.bots.botIdForMainSession(caller.sessionId)
    if (!botId) {
      return fail('Fleet Commander tools are only available inside a Commander Bot main session.')
    }
    const input = isRecord(args) ? args : {}
    try {
      switch (name) {
        case 'list_targets': {
          const targets = await this.bots.listTargets()
          return ok({ targets })
        }
        case 'list_sessions': {
          const sessions = await this.bots.listFleetSessions({
            host: typeof input.host === 'string' ? input.host : undefined,
            project: typeof input.project === 'string' ? input.project : undefined,
            status: typeof input.status === 'string' ? (input.status as SessionStatus) : undefined,
            includeArchived: input.include_archived === true,
          })
          return ok({ sessions })
        }
        case 'get_session': {
          const id = typeof input.id === 'string' ? input.id.trim() : ''
          if (!id) return fail('id is required.')
          const host = typeof input.host === 'string' ? input.host : undefined
          const inspected = await this.bots.inspectFleetSession(host, id)
          const rawReply = inspected.lastReply ?? ''
          const offset =
            typeof input.reply_offset === 'number' && input.reply_offset >= 0
              ? Math.floor(input.reply_offset)
              : 0
          const limit =
            typeof input.reply_limit === 'number' && input.reply_limit > 0
              ? Math.min(Math.floor(input.reply_limit), MAX_REPLY_CHARS)
              : 8_000
          const sliced = rawReply.slice(offset, offset + limit)
          return ok({
            host_id: inspected.hostId,
            host_name: inspected.hostName,
            summary: inspected.summary,
            mode: inspected.mode,
            choices: inspected.choices,
            pending_requests: inspected.pendingRequests,
            last_reply: inspected.lastReply === null ? null : sliced,
            last_reply_offset: offset,
            last_reply_total: rawReply.length,
          })
        }
        case 'session_history': {
          const id = typeof input.id === 'string' ? input.id.trim() : ''
          if (!id) return fail('id is required.')
          const host = typeof input.host === 'string' ? input.host : undefined
          const before = typeof input.before === 'number' ? Math.floor(input.before) : undefined
          const limit = typeof input.limit === 'number' ? Math.floor(input.limit) : undefined
          const history = await this.bots.historyFleetSession(host, id, before, limit)
          return ok(history)
        }
        case 'watch_session': {
          const id = typeof input.id === 'string' ? input.id.trim() : ''
          if (!id) return fail('id is required.')
          const watch = await this.bots.watchSession(botId, {
            host: typeof input.host === 'string' ? input.host : undefined,
            sessionId: id,
            on:
              input.on === 'settled' || input.on === 'turn_end'
                ? (input.on as BotWatchTrigger)
                : 'turn_end',
            proxy: typeof input.proxy === 'boolean' ? input.proxy : true,
            keepWarm: typeof input.keep_warm === 'boolean' ? input.keep_warm : true,
            oneShot: typeof input.one_shot === 'boolean' ? input.one_shot : false,
            note: typeof input.note === 'string' ? input.note : undefined,
          })
          return ok({ watch })
        }
        case 'unwatch_session': {
          const id = typeof input.id === 'string' ? input.id.trim() : ''
          if (!id) return fail('id is required.')
          const removed = await this.bots.unwatchSession(botId, id)
          return ok({ removed })
        }
        case 'start_session': {
          const prompt = typeof input.prompt === 'string' ? input.prompt : ''
          if (!prompt.trim()) return fail('prompt is required.')
          const agent =
            typeof input.agent === 'string'
              ? isValidBotAgent(input.agent)
                ? input.agent
                : null
              : undefined
          if (agent === null) return fail(`Unknown agent "${String(input.agent)}".`)
          const rawWt = input.worktree
          const worktree =
            typeof rawWt === 'boolean'
              ? rawWt
              : isRecord(rawWt)
                ? {
                    ...(typeof rawWt.base === 'string' ? { base: rawWt.base } : {}),
                    ...(typeof rawWt.branch === 'string' ? { branch: rawWt.branch } : {}),
                    ...(rawWt.fetch_remote === true ? { fetchRemote: true } : {}),
                  }
                : undefined
          const started = await this.bots.startFleetSession(botId, {
            host: typeof input.host === 'string' ? input.host : undefined,
            projectPath:
              input.project === null
                ? null
                : typeof input.project === 'string'
                  ? input.project
                  : null,
            ...(agent !== undefined ? { agentId: agent } : {}),
            ...(typeof input.model === 'string' ? { model: input.model } : {}),
            ...(typeof input.effort === 'string' ? { effort: input.effort } : {}),
            ...(typeof input.mode === 'string' ? { mode: input.mode } : {}),
            ...(typeof input.title === 'string' ? { title: input.title } : {}),
            prompt,
            ...(worktree !== undefined ? { worktree } : {}),
            ...(typeof input.report === 'boolean' ? { report: input.report } : {}),
            ...(typeof input.proxy === 'boolean' ? { proxy: input.proxy } : {}),
            ...(typeof input.keep_warm === 'boolean' ? { keepWarm: input.keep_warm } : {}),
            ...(typeof input.note === 'string' ? { note: input.note } : {}),
          })
          return ok({
            host_id: started.hostId,
            host_name: started.hostName,
            session_id: started.summary.id,
            title: started.summary.title,
            branch: started.summary.branch,
            status: started.summary.status,
            watch_id: started.watchId,
          })
        }
        case 'send_message': {
          const id = typeof input.id === 'string' ? input.id.trim() : ''
          const text = typeof input.text === 'string' ? input.text : ''
          if (!id || !text.trim()) return fail('id and text are required.')
          const sent = await this.bots.sendFleetMessage(botId, {
            host: typeof input.host === 'string' ? input.host : undefined,
            sessionId: id,
            text,
            now: input.now === true,
            report: typeof input.report === 'boolean' ? input.report : true,
            proxy: typeof input.proxy === 'boolean' ? input.proxy : true,
            keepWarm: typeof input.keep_warm === 'boolean' ? input.keep_warm : true,
            note: typeof input.note === 'string' ? input.note : undefined,
          })
          return ok({
            host_id: sent.hostId,
            host_name: sent.hostName,
            session_id: id,
            delivered: sent.delivery.delivered,
            ...(sent.delivery.reason ? { reason: sent.delivery.reason } : {}),
            watch_id: sent.watchId,
          })
        }
        case 'stop_session': {
          const id = typeof input.id === 'string' ? input.id.trim() : ''
          if (!id) return fail('id is required.')
          const stopped = await this.bots.stopFleetSession(
            typeof input.host === 'string' ? input.host : undefined,
            id,
          )
          return ok(stopped)
        }
        case 'git_inspect': {
          const project = typeof input.project === 'string' ? input.project.trim() : ''
          if (!project) return fail('project is required.')
          const result = await this.bots.inspectGit(
            typeof input.host === 'string' ? input.host : undefined,
            project,
          )
          return ok(result)
        }
        case 'answer_session_request': {
          const sessionId = typeof input.session_id === 'string' ? input.session_id.trim() : ''
          const requestId = typeof input.request_id === 'string' ? input.request_id.trim() : ''
          if (!sessionId || !requestId) return fail('session_id and request_id are required.')
          let answer: BotRequestAnswer
          if (Array.isArray(input.answers)) {
            answer = { answers: input.answers as QuestionAnswer[] }
          } else if (isRecord(input.values)) {
            answer = { values: input.values as FormValues }
          } else if (typeof input.option_id === 'string' && input.option_id.trim()) {
            answer = {
              optionId: input.option_id.trim(),
              ...(typeof input.note === 'string' ? { note: input.note } : {}),
            }
          } else {
            return fail('Provide one of option_id, answers, or values.')
          }
          const res = await this.bots.answerSessionRequest(botId, {
            host: typeof input.host === 'string' ? input.host : undefined,
            sessionId,
            requestId,
            answer,
            reason: typeof input.reason === 'string' ? input.reason : undefined,
          })
          return ok(res)
        }
        case 'escalate_session_request': {
          const sessionId = typeof input.session_id === 'string' ? input.session_id.trim() : ''
          const requestId = typeof input.request_id === 'string' ? input.request_id.trim() : ''
          const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
          if (!sessionId || !requestId || !summary) {
            return fail('session_id, request_id, and summary are required.')
          }
          const esc = await this.bots.escalateSessionRequest(botId, {
            host: typeof input.host === 'string' ? input.host : undefined,
            sessionId,
            requestId,
            summary,
            recommendation:
              typeof input.recommendation === 'string' ? input.recommendation : undefined,
          })
          return ok({ escalation_id: esc.id, status: esc.status })
        }
        case 'update_bot_memory': {
          const entry = typeof input.entry === 'string' ? input.entry.trim() : ''
          if (!entry) return fail('entry is required.')
          await this.bots.appendMemory(botId, entry)
          return ok({ saved: true })
        }
        default:
          return fail(`Unknown tool "${name}".`)
      }
    } catch (error) {
      const message =
        error instanceof HostError
          ? `[${error.code}] ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error)
      return fail(message)
    }
  }
}
