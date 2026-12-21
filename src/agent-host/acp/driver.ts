// ACP over the stdio of the agent's process: the driver of every agent that speaks ACP.

import type { AgentTransport, DriverContext, HostedDriver, ProcessDriver } from '../driver'
import { FolderConnections } from '../folder-connections'
import { AcpConnection, processTransport, type AcpTransport } from './connection'

function connect(transport: AcpTransport | AgentTransport, context: DriverContext): AcpConnection {
  const { def, hooks, spec, env, home, platform, process: proc } = context
  return AcpConnection.connect(transport, {
    ...hooks,
    agentId: def.id,
    name: def.name,
    ...(def.movedAccounts ? { movedAccounts: def.movedAccounts } : {}),
    ...(spec ? { spec } : {}),
    ...(env ? { env } : {}),
    ...(home ? { home } : {}),
    ...(platform ? { platform } : {}),
    ...(proc ? { process: proc } : {}),
  })
}

export const ACP_DRIVER: ProcessDriver = { kind: 'process', connect }

/**
 * ACP for a harness whose process applies a folder's own config to every session and turns it off
 * only for all of them with `folderConfigOff`: the host runs one process with it off for every
 * session, and a second without it for the folders whose own settings the user let apply.
 */
export const ACP_FOLDERS_DRIVER: HostedDriver = {
  kind: 'hosted',
  connect: (context) => {
    const off = context.folderConfigOff ?? {}
    return new FolderConnections({
      make: (held) => {
        const abort = new AbortController()
        const baseEnv = { ...context.env, ...context.spec.env }
        const env = held ? { ...baseEnv, ...off } : baseEnv
        const child = context.spawn({
          command: context.spec.command,
          args: context.spec.args,
          env,
          signal: abort.signal,
        })
        try {
          const stdio = processTransport(child.stdin!, child.stdout!)
          const connection = connect(
            {
              stream: stdio.stream,
              close: () => {
                stdio.close()
                abort.abort()
              },
            },
            {
              ...context,
              env,
              process: child,
            },
          )
          void connection.closed.then(() => abort.abort())
          return connection
        } catch (error) {
          abort.abort()
          throw error
        }
      },
    })
  },
}
