// The memory tools of the artifacts service: an agent reads Sarto's memory and writes its
// session's project memory, which the thread shows with Undo. Global memory is about the user, so
// an agent only proposes a write there and the user decides in the thread.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { AgentId } from '@shared/agents'
import {
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_ENTRIES_PER_LAYER,
  MEMORY_ID,
  MEMORY_PROPOSALS_WAITING,
  MEMORY_TITLE_CHARS,
  type MemoryAction,
  type MemoryDraft,
  type MemoryEntry,
  type MemoryLayer,
  type MemoryScope,
} from '@shared/memory'
import type { Caller } from '../mcp-common'
import { MemoryError } from './errors'
import type { MemoryService } from './service'

export const LIST_MEMORIES_TOOL = 'list_memories'
export const READ_MEMORY_TOOL = 'read_memory'
export const REMEMBER_TOOL = 'remember'
export const UPDATE_MEMORY_TOOL = 'update_memory'
export const FORGET_MEMORY_TOOL = 'forget_memory'

/** Every memory tool, for the agents that allow them without asking. */
export const MEMORY_TOOL_NAMES = [
  LIST_MEMORIES_TOOL,
  READ_MEMORY_TOOL,
  REMEMBER_TOOL,
  UPDATE_MEMORY_TOOL,
  FORGET_MEMORY_TOOL,
] as const

/** Entries per layer in one list_memories call: a page fits any harness's tool output. */
export const LIST_PAGE = 100
/** The longest query list_memories takes. */
const QUERY_CHARS = 200

export function isMemoryToolName(name: string): boolean {
  return (MEMORY_TOOL_NAMES as readonly string[]).includes(name)
}

const LAYER = {
  type: 'string',
  enum: ['project', 'global'],
  description:
    "project: this project's memory. global: memory about the user, used in every project.",
}
const ID = {
  type: 'string',
  pattern: MEMORY_ID.source,
  maxLength: 64,
  description: 'The entry id, as the index or list_memories shows it in brackets.',
}
const TITLE = {
  type: 'string',
  minLength: 1,
  maxLength: MEMORY_TITLE_CHARS,
  description: 'A short name for the fact.',
}
const DESCRIPTION = {
  type: 'string',
  maxLength: MEMORY_DESCRIPTION_CHARS,
  description: "One line, the entry's line in the index: enough to tell when it matters.",
}
const BODY = {
  type: 'string',
  maxLength: MEMORY_BODY_CHARS,
  description: 'The fact in Markdown, with why it holds and how to apply it.',
}

export const MEMORY_TOOLS: Tool[] = [
  {
    name: LIST_MEMORIES_TOOL,
    title: 'List memories',
    description:
      "Lists the entries of Sarto's memory with their ids and when each was last updated, " +
      `${LIST_PAGE} per layer at a time, newest first: to find entries by words with query, when ` +
      'the index the session started with says some were left out or may be out of date, and to ' +
      'go through a whole layer when remember says it is full.',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { ...LAYER, description: 'One layer; both when left out.' },
        query: {
          type: 'string',
          maxLength: QUERY_CHARS,
          description:
            'Keeps the entries whose id, title, description or body holds every word of it, ' +
            'ignoring case and accents; every entry when left out.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Where the page starts, as the previous page says; 0 when left out.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: READ_MEMORY_TOOL,
    title: 'Read a memory',
    description:
      "Reads an entry of Sarto's memory in full, when its line in the index bears on the task. " +
      'Give both layer (the heading it is listed under: project or global) and id (the text in ' +
      'brackets before its line, such as {"layer": "project", "id": "relay"}); there is no slug ' +
      'or name argument.',
    inputSchema: {
      type: 'object',
      properties: { layer: LAYER, id: ID },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: REMEMBER_TOOL,
    title: 'Remember',
    description:
      'Saves one fact that will help a later session: a preference or correction of the user, or ' +
      'a decision or non-obvious fact about the project that its files do not show, not a log ' +
      'of finished work. When an entry already covers the fact, change that one with ' +
      'update_memory instead. Project memory is saved at once and the user can undo it. Global ' +
      'memory is only for things about the user that hold in every project; it is proposed to ' +
      'the user, who decides. Never save secrets or what the repository, its git history, issues ' +
      'or pull requests already record.',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { ...LAYER, default: 'project' },
        title: TITLE,
        description: DESCRIPTION,
        body: BODY,
      },
      required: ['title', 'description', 'body'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: UPDATE_MEMORY_TOOL,
    title: 'Update a memory',
    description:
      "Changes an entry of Sarto's memory: to correct it once it turned out wrong or out of " +
      'date, to merge another entry on the same fact into it (then forget that one), or rather ' +
      'than adding a near copy. Only for the fact the entry is about; a different fact gets an ' +
      'entry of its own. Give only the fields that change. A global entry is changed only once ' +
      'the user accepts.',
    inputSchema: {
      type: 'object',
      properties: { layer: LAYER, id: ID, title: TITLE, description: DESCRIPTION, body: BODY },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: FORGET_MEMORY_TOOL,
    title: 'Forget a memory',
    description:
      "Removes an entry of Sarto's memory that turned out wrong, no longer holds (a plan " +
      'changed, drafts were picked, the work is done) or that another entry now covers. A ' +
      'project entry can be undone by the user; a global one is removed only once the user ' +
      'accepts.',
    inputSchema: {
      type: 'object',
      properties: { layer: LAYER, id: ID },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

const BOT_READ_LAYER = {
  type: 'string',
  enum: ['bot', 'project', 'global'],
  description:
    'bot: Commander Bot exclusive memory. project: a project memory (pass project, and optional host). global: user-wide memory.',
}
const BOT_WRITE_LAYER = {
  type: 'string',
  enum: ['bot', 'global'],
  description:
    'bot: Commander Bot exclusive memory (saved immediately, with Undo). global: user-wide memory (proposed to the user for approval).',
}
const PROJECT_ARG = {
  type: 'string',
  maxLength: 512,
  description:
    'When layer is "project", the project folder path or project name whose memory to inspect.',
}
const HOST_ARG = {
  type: 'string',
  maxLength: 200,
  description:
    'Optional remote host id or name from list_targets when inspecting a remote project memory; omit for this computer.',
}

/** Memory tool definitions exposed to Commander Bot sessions (bot exclusive + project read + global). */
export const BOT_MEMORY_TOOLS: Tool[] = [
  {
    name: LIST_MEMORIES_TOOL,
    title: 'List memories (Bot, project, or global)',
    description:
      "Lists entries in Sarto's memory: the Commander Bot's own exclusive memory (layer='bot'), " +
      "global user memory (layer='global'), or any local/remote project's memory " +
      "(layer='project' with project path or name, plus optional host). Omit layer to list bot and global memories.",
    inputSchema: {
      type: 'object',
      properties: {
        layer: { ...BOT_READ_LAYER, description: 'One layer; bot + global when omitted.' },
        project: PROJECT_ARG,
        host: HOST_ARG,
        query: {
          type: 'string',
          maxLength: QUERY_CHARS,
          description:
            'Keeps entries whose id, title, description or body holds every word of it, ignoring case and accents.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Where the page starts; 0 when omitted.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: READ_MEMORY_TOOL,
    title: 'Read a memory entry',
    description:
      "Reads one entry of Sarto's memory in full. Pass layer ('bot', 'project', or 'global') and " +
      "id (from brackets in the index or list_memories). For layer='project', also pass project " +
      '(and host if on a remote computer).',
    inputSchema: {
      type: 'object',
      properties: { layer: BOT_READ_LAYER, id: ID, project: PROJECT_ARG, host: HOST_ARG },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: REMEMBER_TOOL,
    title: 'Remember (Bot exclusive or global)',
    description:
      'Saves a standing owner preference, decision guideline, or fleet orchestration note to ' +
      "Commander Bot's exclusive memory (default layer='bot', saved immediately with Undo), or " +
      "proposes a universal user fact for global memory (layer='global', requires owner approval). " +
      'Never save secrets. Project memories are read-only from the Bot.',
    inputSchema: {
      type: 'object',
      properties: {
        layer: { ...BOT_WRITE_LAYER, default: 'bot' },
        title: TITLE,
        description: DESCRIPTION,
        body: BODY,
      },
      required: ['title', 'description', 'body'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: UPDATE_MEMORY_TOOL,
    title: 'Update a memory entry',
    description:
      'Updates an existing Bot exclusive memory (saved immediately with Undo) or proposes an ' +
      'update to a global memory entry. Give only the fields that change.',
    inputSchema: {
      type: 'object',
      properties: {
        layer: BOT_WRITE_LAYER,
        id: ID,
        title: TITLE,
        description: DESCRIPTION,
        body: BODY,
      },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: FORGET_MEMORY_TOOL,
    title: 'Forget a memory entry',
    description:
      'Removes a stale or superseded Bot exclusive memory (with Undo) or proposes removing a global memory.',
    inputSchema: {
      type: 'object',
      properties: { layer: BOT_WRITE_LAYER, id: ID },
      required: ['layer', 'id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

export interface MemoryToolsDeps {
  service: MemoryService
  /** The project of the caller's session, null for a session without one. */
  projectOf(caller: Caller): string | null
  /** Whether the caller session belongs to the Commander Bot (unlocks bot layer & project memory reads). */
  isBotSession?(sessionId: string): boolean
  /** Reads project memories on a paired remote host (or resolves local/remote host refs) for Bot sessions. */
  remoteProjectMemories?(
    host: string,
    project: string,
  ): Promise<{ hostName: string; projectName: string; entries: MemoryEntry[] } | null>
  /** A project or bot memory write happened: the host adds the thread row. */
  written(
    sessionId: string,
    write: {
      layer: 'project' | 'bot'
      action: MemoryAction
      memoryId: string
      title: string
      undo: string
    },
  ): void
  /**
   * A global write is proposed: the host adds the card, unless the session has no thread
   * (`closed`) or enough proposals already wait in it (`full`).
   */
  proposed(
    sessionId: string,
    proposal: {
      action: MemoryAction
      memoryId: string | null
      title: string
      draft: MemoryDraft | null
    },
  ): 'added' | 'closed' | 'full'
  agentOf(sessionId: string): AgentId | null
}

type Args = Record<string, unknown>

const ALLOWED: Record<string, readonly string[]> = {
  [LIST_MEMORIES_TOOL]: ['layer', 'query', 'offset'],
  [READ_MEMORY_TOOL]: ['layer', 'id'],
  [REMEMBER_TOOL]: ['layer', 'title', 'description', 'body'],
  [UPDATE_MEMORY_TOOL]: ['layer', 'id', 'title', 'description', 'body'],
  [FORGET_MEMORY_TOOL]: ['layer', 'id'],
}

const BOT_ALLOWED: Record<string, readonly string[]> = {
  [LIST_MEMORIES_TOOL]: ['layer', 'project', 'host', 'query', 'offset'],
  [READ_MEMORY_TOOL]: ['layer', 'id', 'project', 'host'],
  [REMEMBER_TOOL]: ['layer', 'title', 'description', 'body'],
  [UPDATE_MEMORY_TOOL]: ['layer', 'id', 'title', 'description', 'body'],
  [FORGET_MEMORY_TOOL]: ['layer', 'id'],
}

function invalid(message: string): MemoryError {
  return new MemoryError('invalid', message)
}

function args(name: string, input: unknown, isBot: boolean): Args {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('The arguments must be an object.')
  }
  const allowed = isBot ? BOT_ALLOWED[name]! : ALLOWED[name]!
  const unknown = Object.keys(input).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw invalid(`Unknown argument ${unknown}.`)
  return input as Args
}

function layerOf(o: Args, fallback: MemoryLayer | null, isBot: boolean): MemoryLayer | null {
  if (o.layer === undefined || o.layer === null) return fallback
  if (o.layer === 'project' || o.layer === 'global') return o.layer
  if (isBot && o.layer === 'bot') return 'bot'
  throw invalid(
    isBot ? 'layer must be bot, project or global.' : 'layer must be project or global.',
  )
}

function idOf(o: Args): string {
  if (typeof o.id !== 'string' || !MEMORY_ID.test(o.id)) {
    throw invalid(`id must be an entry id as ${LIST_MEMORIES_TOOL} shows it, such as run-tests.`)
  }
  return o.id
}

function field(o: Args, key: string, required: boolean): string | undefined {
  const value = o[key]
  if ((value === undefined || value === null) && !required) return undefined
  if (typeof value !== 'string') throw invalid(`${key} must be a string.`)
  return value
}

function day(at: number): string {
  return new Date(at).toISOString().slice(0, 10)
}

function offsetOf(o: Args): number {
  if (o.offset === undefined || o.offset === null) return 0
  if (typeof o.offset !== 'number' || !Number.isInteger(o.offset) || o.offset < 0) {
    throw invalid('offset must be a whole number, 0 or more.')
  }
  return o.offset
}

/** The query's words, folded; null when there is no query. */
function queryOf(o: Args): string[] | null {
  if (o.query === undefined || o.query === null) return null
  if (typeof o.query !== 'string') throw invalid('query must be a string.')
  if (o.query.length > QUERY_CHARS) {
    throw invalid(`query must be at most ${QUERY_CHARS} characters.`)
  }
  const words = fold(o.query)
    .split(/\s+/)
    .filter((word) => word !== '')
  return words.length === 0 ? null : words
}

/** Lower case without accents, so a query matches whatever case and accents an entry uses. */
function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}

function matches(entry: MemoryEntry, words: string[]): boolean {
  const text = fold([entry.id, entry.title, entry.description, entry.body].join('\n'))
  return words.every((word) => text.includes(word))
}

function listed(
  heading: string,
  layer: MemoryLayer,
  all: MemoryEntry[],
  offset: number,
  words: string[] | null,
): string[] {
  if (all.length === 0) return [heading, '(none yet)']
  const query = words === null ? null : JSON.stringify(words.join(' '))
  const entries = words === null ? all : all.filter((entry) => matches(entry, words))
  if (entries.length === 0) {
    return [heading, `(none of its ${all.length} entries matches ${query})`]
  }
  const page = entries.slice(offset, offset + LIST_PAGE)
  if (page.length === 0) {
    const what = query === null ? 'entries' : `entries matching ${query}`
    return [heading, `(it holds ${entries.length} ${what}, all before offset ${offset})`]
  }
  const range =
    `entries ${offset + 1} to ${offset + page.length} of ${entries.length}` +
    (query === null ? '' : ` matching ${query}`)
  const lines = [
    `${heading.replace(/:$/, '')}, ${range}:`,
    ...page.map((entry) => {
      const text = entry.description === '' ? entry.title : `${entry.title}: ${entry.description}`
      return `- [${entry.id}] ${text} (updated ${day(entry.updatedAt)})`
    }),
  ]
  const next = offset + page.length
  if (next < entries.length) {
    lines.push(
      `(${entries.length - next} more; ${LIST_MEMORIES_TOOL} with layer ${layer}` +
        (query === null ? '' : `, query ${query}`) +
        ` and offset ${next} shows the next page)`,
    )
  }
  return lines
}

function done(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] }
}

const PROPOSED =
  'nothing is saved unless they accept. Carry on with your task; do not propose it again.'

/** Why a new entry was refused for a full layer, and how the agent makes room. */
function full(layer: MemoryLayer): MemoryError {
  const through =
    layer === 'project' || layer === 'bot'
      ? 'forget the entries that are wrong, out of date or covered by another, merge entries on ' +
        `the same fact into one with ${UPDATE_MEMORY_TOOL} and ${FORGET_MEMORY_TOOL}, and ` +
        'tighten the rest'
      : 'propose forgetting the entries that no longer hold and merging those on the same fact; ' +
        `the user decides each, and at most ${MEMORY_PROPOSALS_WAITING} proposals wait at once`
  return new MemoryError(
    'full',
    `This memory holds ${MEMORY_ENTRIES_PER_LAYER} entries, its limit, so nothing was saved. Go ` +
      'through all of it now, even if this fact fits an existing entry: read every page of ' +
      `${LIST_MEMORIES_TOOL} with layer ${layer} before changing anything, then ${through}. ` +
      'Read an entry in full only when its line does not tell. Aim to free about a tenth of ' +
      'the limit so the next saves do not hit it again, but never forget an entry that still ' +
      'holds just to get there; then save the fact. Never rewrite an unrelated entry to make ' +
      'room.',
  )
}

/** A new entry's write, whose refusal for a full layer tells the agent how to make room. */
async function withRoom<T>(layer: MemoryLayer, write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (error) {
    if (error instanceof MemoryError && error.code === 'full') throw full(layer)
    throw error
  }
}

const NO_PROJECT =
  'This session has no project, so it has no project memory. Use global memory only for things ' +
  'about the user that hold in every project.'

export class MemoryTools {
  constructor(private readonly deps: MemoryToolsDeps) {}

  /** Serves a call; a refusal becomes a tool error whose text says why. */
  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    if (!isMemoryToolName(name)) throw new Error(`Unknown tool ${name}`)
    try {
      if (!this.deps.service.enabled) {
        throw new MemoryError(
          'off',
          "Sarto's memory is turned off. Do not use the memory tools in this session.",
        )
      }
      const isBot = this.deps.isBotSession?.(caller.sessionId) === true
      const o = args(name, input, isBot)
      switch (name) {
        case LIST_MEMORIES_TOOL:
          return await this.list(
            caller,
            layerOf(o, null, isBot),
            queryOf(o),
            offsetOf(o),
            isBot,
            field(o, 'project', false),
            field(o, 'host', false),
          )
        case READ_MEMORY_TOOL:
          return await this.read(
            caller,
            layerOf(o, null, isBot),
            idOf(o),
            isBot,
            field(o, 'project', false),
            field(o, 'host', false),
          )
        case REMEMBER_TOOL:
          return await this.remember(
            caller,
            layerOf(o, isBot ? 'bot' : 'project', isBot)!,
            {
              title: field(o, 'title', true)!,
              description: field(o, 'description', true)!,
              body: field(o, 'body', true)!,
            },
            isBot,
          )
        case UPDATE_MEMORY_TOOL:
          return await this.update(
            caller,
            layerOf(o, null, isBot),
            idOf(o),
            {
              title: field(o, 'title', false),
              description: field(o, 'description', false),
              body: field(o, 'body', false),
            },
            isBot,
          )
        default:
          return await this.forget(caller, layerOf(o, null, isBot), idOf(o), isBot)
      }
    } catch (error) {
      if (!(error instanceof MemoryError)) throw error
      return {
        content: [{ type: 'text', text: error.english }],
        structuredContent: { code: error.code, message: error.english },
        isError: true,
      }
    }
  }

  /** The scope of a layer for writes (or ordinary session reads). */
  private scope(caller: Caller, layer: MemoryLayer | null, isBot = false): MemoryScope {
    if (layer === null) {
      throw invalid(isBot ? 'layer must be bot or global.' : 'layer must be project or global.')
    }
    if (layer === 'global') return { layer: 'global' }
    if (layer === 'bot') {
      if (!isBot) throw invalid('layer must be project or global.')
      return { layer: 'bot' }
    }
    if (isBot) {
      throw invalid(
        'Project memory is read-only from the Commander Bot. Save Bot rules to layer "bot", or ask a session in that project to update its project memory.',
      )
    }
    const project = this.deps.projectOf(caller)
    if (project === null) throw invalid(NO_PROJECT)
    return { layer: 'project', project }
  }

  private async loadBotProjectEntries(
    projectRef: string,
    hostRef?: string,
  ): Promise<{ heading: string; entries: MemoryEntry[] }> {
    const trimmedProject = projectRef.trim()
    if (!trimmedProject) throw invalid('project must be a non-empty project path or name.')
    const trimmedHost = hostRef?.trim()
    if (trimmedHost && this.deps.remoteProjectMemories) {
      const remote = await this.deps.remoteProjectMemories(trimmedHost, trimmedProject)
      if (!remote) {
        throw new MemoryError(
          'not_found',
          `No project matching "${trimmedProject}" found on host "${trimmedHost}".`,
        )
      }
      return {
        heading: `Project memory (${remote.projectName} on ${remote.hostName}):`,
        entries: remote.entries,
      }
    }
    const known = this.deps.service.resolveProject(trimmedProject)
    if (!known) {
      throw new MemoryError(
        'not_found',
        `Sarto has no local project matching "${trimmedProject}". Pass a project path or name from list_targets.`,
      )
    }
    const entries = await this.deps.service.list({ layer: 'project', project: known.path })
    return { heading: `Project memory (${known.name}):`, entries }
  }

  private async list(
    caller: Caller,
    layer: MemoryLayer | null,
    words: string[] | null,
    offset: number,
    isBot = false,
    projectRef?: string,
    hostRef?: string,
  ): Promise<CallToolResult> {
    if (isBot) {
      const effectiveLayer = layer ?? (projectRef ? 'project' : null)
      if (effectiveLayer === 'project') {
        if (!projectRef) {
          throw invalid(
            'Pass project (folder path or project name, plus optional host) when listing project memory.',
          )
        }
        const { heading, entries } = await this.loadBotProjectEntries(projectRef, hostRef)
        return done(listed(heading, 'project', entries, offset, words).join('\n'))
      }
      const lines: string[] = []
      if (effectiveLayer === null || effectiveLayer === 'bot') {
        const entries = await this.deps.service.list({ layer: 'bot' })
        lines.push(...listed('Bot exclusive memory:', 'bot', entries, offset, words))
      }
      if (effectiveLayer === null || effectiveLayer === 'global') {
        const entries = await this.deps.service.list({ layer: 'global' })
        lines.push(...listed('Global memory (about the user):', 'global', entries, offset, words))
      }
      return done(lines.join('\n'))
    }

    const project = this.deps.projectOf(caller)
    if (layer === 'project' && project === null) throw invalid(NO_PROJECT)
    const lines: string[] = []
    if (layer !== 'global' && project !== null) {
      const entries = await this.deps.service.list({ layer: 'project', project })
      lines.push(...listed('Project memory:', 'project', entries, offset, words))
    }
    if (layer !== 'project') {
      const entries = await this.deps.service.list({ layer: 'global' })
      lines.push(...listed('Global memory (about the user):', 'global', entries, offset, words))
    }
    return done(lines.join('\n'))
  }

  private async existing(scope: MemoryScope, id: string): Promise<MemoryEntry> {
    const entry = await this.deps.service.get(scope, id)
    if (entry) return entry
    throw new MemoryError(
      'not_found',
      `No ${scope.layer} memory entry has the id ${id}. ${LIST_MEMORIES_TOOL} shows the ids.`,
    )
  }

  private async read(
    caller: Caller,
    layer: MemoryLayer | null,
    id: string,
    isBot = false,
    projectRef?: string,
    hostRef?: string,
  ): Promise<CallToolResult> {
    let entry: MemoryEntry
    if (isBot && layer === 'project') {
      if (!projectRef) {
        throw invalid(
          'Pass project (folder path or project name, plus optional host) when reading a project memory.',
        )
      }
      const { entries } = await this.loadBotProjectEntries(projectRef, hostRef)
      const found = entries.find((candidate) => candidate.id === id)
      if (!found) {
        throw new MemoryError(
          'not_found',
          `No project memory entry has the id ${id} in "${projectRef}". ${LIST_MEMORIES_TOOL} shows the ids.`,
        )
      }
      entry = found
    } else {
      entry = await this.existing(this.scope(caller, layer, isBot), id)
    }
    const by = entry.source.agentId ?? 'the user'
    const lines = [entry.title]
    if (entry.description !== '') lines.push(entry.description)
    lines.push(`Updated ${day(entry.updatedAt)} by ${by}.`, '', entry.body)
    return done(lines.join('\n'))
  }

  private by(caller: Caller) {
    return { agentId: this.deps.agentOf(caller.sessionId), sessionId: caller.sessionId }
  }

  private propose(
    caller: Caller,
    proposal: {
      action: MemoryAction
      memoryId: string | null
      title: string
      draft: MemoryDraft | null
    },
  ): CallToolResult {
    const outcome = this.deps.proposed(caller.sessionId, proposal)
    if (outcome === 'closed') {
      throw new MemoryError('not_found', 'This session is not open, so it cannot propose a write.')
    }
    if (outcome === 'full') {
      throw new MemoryError(
        'full',
        `${MEMORY_PROPOSALS_WAITING} proposals already wait for the user in this session. Propose ` +
          'more only after they answer.',
      )
    }
    return done(`Proposed to the user for global memory. They decide in the thread; ${PROPOSED}`)
  }

  private async remember(
    caller: Caller,
    layer: MemoryLayer,
    draft: MemoryDraft,
    isBot = false,
  ): Promise<CallToolResult> {
    const scope = this.scope(caller, layer, isBot)
    if (scope.layer === 'global') {
      const checked = await withRoom(scope.layer, this.deps.service.check(scope, null, draft))
      return this.propose(caller, {
        action: 'remember',
        memoryId: null,
        title: checked.title,
        draft: checked,
      })
    }
    const { entry, undo } = await withRoom(
      scope.layer,
      this.deps.service.save(scope, null, draft, this.by(caller)),
    )
    const writtenLayer: 'project' | 'bot' = scope.layer === 'bot' ? 'bot' : 'project'
    this.deps.written(caller.sessionId, {
      layer: writtenLayer,
      action: 'remember',
      memoryId: entry.id,
      title: entry.title,
      undo,
    })
    return done(
      `Saved to ${writtenLayer} memory as ${entry.id}. The user can undo it from the thread.`,
    )
  }

  private async update(
    caller: Caller,
    layer: MemoryLayer | null,
    id: string,
    change: Partial<MemoryDraft>,
    isBot = false,
  ): Promise<CallToolResult> {
    if (
      change.title === undefined &&
      change.description === undefined &&
      change.body === undefined
    ) {
      throw invalid('Give at least one of title, description and body.')
    }
    const scope = this.scope(caller, layer, isBot)
    const entry = await this.existing(scope, id)
    const draft: MemoryDraft = {
      title: change.title ?? entry.title,
      description: change.description ?? entry.description,
      body: change.body ?? entry.body,
    }
    if (scope.layer === 'global') {
      const checked = await this.deps.service.check(scope, id, draft)
      return this.propose(caller, {
        action: 'update',
        memoryId: id,
        title: checked.title,
        draft: checked,
      })
    }
    const saved = await this.deps.service.save(scope, id, draft, this.by(caller))
    const writtenLayer: 'project' | 'bot' = scope.layer === 'bot' ? 'bot' : 'project'
    this.deps.written(caller.sessionId, {
      layer: writtenLayer,
      action: 'update',
      memoryId: id,
      title: saved.entry.title,
      undo: saved.undo,
    })
    return done(`Updated ${id} in ${writtenLayer} memory. The user can undo it from the thread.`)
  }

  private async forget(
    caller: Caller,
    layer: MemoryLayer | null,
    id: string,
    isBot = false,
  ): Promise<CallToolResult> {
    const scope = this.scope(caller, layer, isBot)
    if (scope.layer === 'global') {
      const entry = await this.existing(scope, id)
      return this.propose(caller, {
        action: 'forget',
        memoryId: id,
        title: entry.title,
        draft: null,
      })
    }
    const { undo, title } = await this.deps.service.remove(scope, id, this.by(caller))
    const writtenLayer: 'project' | 'bot' = scope.layer === 'bot' ? 'bot' : 'project'
    this.deps.written(caller.sessionId, {
      layer: writtenLayer,
      action: 'forget',
      memoryId: id,
      title,
      undo,
    })
    return done(`Removed ${id} from ${writtenLayer} memory. The user can undo it from the thread.`)
  }
}
