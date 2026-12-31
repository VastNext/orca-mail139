// esbuild 构建脚本：把 mcp/server.mjs 及其 npm 依赖打包成零依赖单文件
// 产物 mcp/dist/mail139.cjs（Orca 插件不跑构建，产物必须随仓库提交）
//
// 构建依赖目录：优先插件外的 ../mail139-build/node_modules（Orca 50MiB 安装体积
// 限制，node_modules 不能留在插件目录里），不存在时回退到本地 node_modules，
// 保证克隆仓库后 npm install 即可复现构建。
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const depsCandidates = [path.join(here, '..', 'mail139-build', 'node_modules'), path.join(here, 'node_modules')]
const depsDir = depsCandidates.find((dir) => {
  try {
    createRequire(path.join(dir, 'esbuild', 'package.json')).resolve('esbuild')
    return true
  } catch {
    return false
  }
})
if (!depsDir) throw new Error('未找到 esbuild：请先安装依赖（npm install 或装到 ../mail139-build/node_modules）')
// esbuild 本体也装在依赖目录里，用 createRequire 定位
const { build } = createRequire(path.join(depsDir, 'esbuild', 'package.json'))('esbuild')

// 把 MCP SDK 拖进来的未使用依赖（ajv/ip-address）与 imapflow 运行时不会触达的
// 日志/代理家族（pino、socks 等）替换为空模块，大幅减小产物体积。
const stubUnusedDeps = {
  name: 'stub-unused-deps',
  setup(b) {
    const stub = path.join(here, 'mcp', 'stub.js')
    b.onResolve(
      {
        filter: /^(ajv|ajv-formats|ip-address|pino|sonic-boom|thread-stream|@pinojs|quick-format-unescaped|safe-stable-stringify|atomic-sleep|on-exit-leak-free|socks|smart-buffer)(\/.*)?$/,
      },
      () => ({ path: stub }),
    )
  },
}

// 注意：不做 minify——Orca 目录审核要求 bundle 保持可读、可与源码对照
await build({
  entryPoints: ['mcp/server.mjs'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'mcp/dist/mail139.cjs',
  minify: false,
  sourcemap: false,
  logLevel: 'info',
  nodePaths: [depsDir],
  plugins: [stubUnusedDeps],
})
