// 空模块（深链 Proxy）：esbuild 插件把 MCP SDK 拖进来的未使用依赖
// （ajv / ip-address 及其子路径）指到这里，省约 330KB。
// 某些依赖方在模块顶层读取 stub 的具名属性（如 codegen.LTE），
// 因此任何属性访问都返回一个安全的链式代理。
function makeChain() {
  const fn = function stub() {
    return undefined
  }
  return new Proxy(fn, {
    get(_target, prop) {
      if (prop === '__esModule') return true
      if (prop === 'default') return makeChain()
      if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') {
        return () => ''
      }
      if (prop === 'then') return undefined
      return makeChain()
    },
  })
}

export default makeChain()
// 已知具名导入（socks/pino 等被 stub 的模块的导出名）；遇到新名字时在此补充
export const SocksClient = makeChain()
export const socksDispatcher = makeChain()
export const pino = makeChain()
export const destination = makeChain()
export const transport = makeChain()
export const multistream = makeChain()
export const stdTimeFunctions = makeChain()
export const Ajv = makeChain()
export const default_1 = makeChain()
