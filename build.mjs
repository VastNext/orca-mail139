// esbuild 构建脚本：把 mcp/server.mjs 及其 npm 依赖打包成零依赖单文件
// 产物 mcp/dist/mail139.cjs（Orca 插件不跑构建，产物必须随仓库提交）
//
// 依赖安装在插件目录外的 ../mail139-build/node_modules（安装体积限制 50MiB，
// node_modules 不能留在插件目录里），esbuild 通过 nodePaths 解析。
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const depsDir = path.join(here, '..', 'mail139-build', 'node_modules')
// esbuild 本体也装在插件外的依赖目录里，用 createRequire 定位
const { build } = createRequire(path.join(depsDir, 'esbuild', 'package.json'))('esbuild')

// 把 MCP SDK 拖进来的未使用依赖（ajv/ip-address 及其子路径）替换为空模块，
// 省约 330KB；本插件的工具 schema 校验不经过这两者。
const stubUnusedDeps = {
  name: 'stub-unused-deps',
  setup(b) {
    const stub = path.join(here, 'mcp', 'stub.js')
    // ajv/ajv-formats/ip-address：MCP SDK 未使用的校验依赖
    // pino 家族 + socks 家族：imapflow 的日志与 SOCKS 代理支持，
    // 本插件 logger:false 且不用代理选项，运行时不触达这些模块
    b.onResolve(
      {
        filter: /^(ajv|ajv-formats|ip-address|pino|sonic-boom|thread-stream|@pinojs|quick-format-unescaped|safe-stable-stringify|atomic-sleep|on-exit-leak-free|socks|smart-buffer)(\/.*)?$/,
      },
      () => ({ path: stub }),
    )
  },
}

await build({
  entryPoints: ['mcp/server.mjs'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'mcp/dist/mail139.cjs',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  nodePaths: [depsDir],
  plugins: [stubUnusedDeps],
})
