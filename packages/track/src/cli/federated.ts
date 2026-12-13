import { VERSION } from '../version.js'
import { runCli } from './index.js'

export const version = VERSION

export function run(argv: string[]): ReturnType<typeof runCli> {
  return runCli(argv, {
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  })
}
