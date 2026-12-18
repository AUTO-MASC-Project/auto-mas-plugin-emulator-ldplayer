import type { Environment } from '@auto-mas/plugin-sdk/server/environment'
import type { Feature } from '@auto-mas/plugin-sdk/server/features'
import { ldplayerDriver } from './lib/ldplayer.ts'

export default function createFeature(): Feature {
  return { id: 'emulator-ldplayer', name: ldplayerDriver.label, description: '通过雷电多开命令行发现并管理雷电模拟器实例', component: {
    inject: ['mas.environment'], apply(ctx) {
      const environment = ctx.get('mas.environment') as Environment
      ctx.effect(() => environment.emulators.registerDriver('ldplayer', ldplayerDriver))
    },
  } }
}
