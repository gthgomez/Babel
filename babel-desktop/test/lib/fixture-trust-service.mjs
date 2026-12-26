import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** The selected test CLI must expose the same trust API as an installed command. */
export async function installFixtureTrustService(root) {
  const config = join(root, 'config')
  const service = new URL('../../../babel-cli/dist/config/workspaceTrust.js', import.meta.url)
  await mkdir(config, { recursive: true })
  await writeFile(join(config, 'workspaceTrust.js'), 'export * from ' + JSON.stringify(service.href) + '\n')
}
