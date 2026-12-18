import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import {
  instanceIndex, prepareManagedInstance,
  type EmulatorConnection, type EmulatorDriver, type EmulatorInstance, type EnvironmentHost, type InstanceControl,
} from '@auto-mas/plugin-sdk/server/environment'

type CommandHost = Pick<EnvironmentHost, 'command' | 'tcpOwner'>

const executables = ['ldconsole.exe', 'dnconsole.exe']

function integer(value: unknown, maximum = 2147483647) {
  const number = Number(value)
  if (Number.isSafeInteger(number) && number > 0 && number <= maximum) return number
}

function adbAddress(value: unknown) {
  return typeof value === 'string' && /^(?:emulator-\d+|(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5})$/u.test(value) ? value : undefined
}

async function regularFile(path: string) {
  try { return (await stat(path)).isFile() }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return false
  }
}

export function ldCommand(command: string | undefined) {
  if (!command || !isAbsolute(command) || !executables.includes(win32.basename(command).toLowerCase())) {
    throw new Error(`请选择 ${executables.join(' 或 ')} 的绝对路径`)
  }
  return command
}

export function parseLdInstances(stdout: string): EmulatorInstance[] {
  const rows: EmulatorInstance[] = []
  for (const line of stdout.replace(/^\uFEFF/u, '').trim().split(/\r?\n/u)) {
    // The instance name may contain a comma. The numeric fields following it are fixed by list2.
    const fields = /^(\d+),(.+?),(-?\d+),(-?\d+),([01]),(-?\d+),(-?\d+)(?:,\d+,\d+,\d+)?$/u.exec(line.trim())
    const index = instanceIndex(fields?.[1])
    if (!fields || index === undefined) continue
    const pid = integer(fields[7])
    rows.push({ index, name: fields[2], running: fields[5] === '1' || !!pid || !!integer(fields[6]), booted: fields[5] === '1', pid })
  }
  if (stdout.trim() && !rows.length) throw new Error('雷电命令行未返回有效的实例列表')
  return rows
}

async function runLd(host: CommandHost, command: string, args: string[], signal: AbortSignal) {
  const result = await host.command(command, args, signal)
  if (result.code) throw new Error(`雷电 ${args[0]} 命令失败`)
  return result.stdout
}

async function list(host: CommandHost, command: string, signal: AbortSignal) {
  return parseLdInstances(await runLd(host, command, ['list2'], signal))
}

async function status(host: CommandHost, command: string, index: string, signal: AbortSignal) {
  const instance = (await list(host, command, signal)).find(item => item.index === index)
  if (!instance) throw new Error(`模拟器实例 ${index} 不存在`)
  return instance
}

async function connection(host: CommandHost, command: string, instance: EmulatorInstance, adbPath: string | undefined,
  signal: AbortSignal): Promise<EmulatorConnection | undefined> {
  const bundled = join(dirname(command), 'adb.exe')
  const adb = adbPath || (await regularFile(bundled) ? bundled : 'adb')
  const output = await runLd(host, command, ['adb', '--index', instance.index, '--command', 'get-serialno'], signal)
  const serials = [...new Set(output.trim().split(/\r?\n/u).map(line => adbAddress(line.trim())).filter(Boolean))]
  if (serials.length === 1 && serials[0]) return { address: serials[0], adbPath: adb }
  const port = 5555 + Number(instance.index) * 2
  if (port <= 65535 && instance.pid && await host.tcpOwner?.(`127.0.0.1:${port}`, signal) === instance.pid) {
    return { address: `emulator-${port - 1}`, adbPath: adb }
  }
  return undefined
}

function control(host: CommandHost, command: string, adbPath: string | undefined): InstanceControl {
  return {
    requiresBooted: true,
    status: (index, signal) => status(host, command, index, signal),
    start: (index, signal) => runLd(host, command, ['launch', '--index', index], signal),
    stop: (index, signal) => runLd(host, command, ['quit', '--index', index], signal),
    connection: (instance, signal) => connection(host, command, instance, adbPath, signal),
  }
}

const resolutions = [{ label: '720p', value: '1280,720,240' }, { label: '1080p', value: '1920,1080,320' }]
const memories = ['512', '1024', '2048', '4096', '8192']
const cores = ['1', '2', '3', '4']

export const ldplayerDriver: EmulatorDriver = {
  label: '雷电模拟器',
  commandField: { label: '雷电多开命令行', hint: '选择安装目录的 ldconsole.exe 或 dnconsole.exe。' },
  // The console tools carry no product version; the player beside them does.
  versionFile: command => join(dirname(command), 'dnplayer.exe'),
  command: ldCommand,
  discovery: {
    commands: ['ldconsole.exe', 'dnconsole.exe', 'LDPlayer9/ldconsole.exe', 'LDPlayer64/ldconsole.exe'],
    roots: ['LDPlayer', 'leidian'], keywords: ['LDPlayer', '雷电', 'dnplayer', 'ldconsole'],
  },
  list: (command, host, signal) => list(host, command, signal),
  prepare: context => prepareManagedInstance(context, control(context.host, context.command, context.profile.adbPath)),
  connection: ({ command, instance, profile, host, signal }) => connection(host, command, instance, profile.adbPath, signal),
  maintenance: {
    actions: [{ id: 'start', label: '启动', target: 'instance' }, { id: 'stop', label: '关闭实例', target: 'instance' }],
    settings: [
      { key: 'resolution', label: '分辨率', kind: 'select', default: resolutions[0].value, options: resolutions },
      { key: 'memory', label: '内存', kind: 'select', default: '4096', options: memories.map(value => ({ label: `${value} MB`, value })) },
      { key: 'cpu', label: 'CPU 核数', kind: 'select', default: '4', options: cores.map(value => ({ label: value, value })) },
    ],
    installApk: true,
    async operate({ action, index, input, command, host, signal }) {
      if (index === undefined) throw new Error('请选择雷电实例')
      if (action === 'start') return runLd(host, command, ['launch', '--index', index], signal)
      if (action === 'stop') return runLd(host, command, ['quit', '--index', index], signal)
      if (action === 'install') {
        if (typeof input.apk !== 'string' || !isAbsolute(input.apk) || !/\.apk$/iu.test(input.apk)) throw new Error('请输入 APK 文件的绝对路径')
        return runLd(host, command, ['installapp', '--index', index, '--filename', input.apk], signal)
      }
      if (action !== 'set') throw new Error('不支持的雷电实例操作')
      if ((await status(host, command, index, signal)).running) throw new Error('请先关闭雷电实例再修改性能设置')
      const cpu = String(input.cpu)
      const memory = String(input.memory)
      const resolution = String(input.resolution)
      if (!cores.includes(cpu) || !memories.includes(memory) || !resolutions.some(item => item.value === resolution)) {
        throw new Error('请选择雷电支持的分辨率、内存与核数')
      }
      return runLd(host, command, ['modify', '--index', index, '--resolution', resolution, '--cpu', cpu, '--memory', memory], signal)
    },
  },
}
