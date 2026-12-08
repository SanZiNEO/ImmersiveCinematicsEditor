/**
 * 守卫共享豁免表（G6 唯一校验对象）。
 *
 * 条目格式：`<规则编号>: <对象> — <理由>`，例如
 *   'G1: demo.tmp — 临时插件，等待 04 轮登记'
 *   'G2: demo.command.foo — 命令面迁移中，暂不注册'
 *   'G4: packages/webui/src/app/main.ts:31 — 主题启动缓存读取点'
 *
 * 值必须是 string 且 trim 非空；新增条目必须过 exemptions-guard.ts 的
 * 类型校验与 probe 反查（“已实现却仍豁免”同样 FAIL）。
 */
export const GUARD_EXEMPTIONS: Record<string, string> = {
  'G1: demo.extra — 05-13 C13 验收夹具，仅由测试显式注入，不进入生产内置清单':
    '05-13 C13 验收夹具，仅由测试显式注入，不进入生产内置清单',
  'G1: demo.kitchen-sink — 04-11 七类贡献验收夹具，manifest 依赖 JSON import，不进入生产内置清单':
    '04-11 七类贡献验收夹具，manifest 依赖 JSON import，不进入生产内置清单',
}
