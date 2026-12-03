/**
 * 粘贴导入时对「键值对字段」做一次卫生检查（MCP 的 env/headers、注入条目的 headers）
 *
 * 面板把键值对存成每行 `KEY=value` 的多行文本，保存时再按第一个 `=` 拆开。所以：
 * - 键含 `=` → 拆错位（`{"A=B": "v"}` 变成 `A → "B=v"`），静默改写；
 * - 键或值含换行 → 一条被拆成两条；
 * - 空键 → 落成 `=v`，保存链路报「必须是 KEY=value」，与粘贴内容对不上号。
 *
 * 前两种直接报错（用户改粘贴内容），空键丢弃（没有语义）。设计记录见
 * .scratch/entries-import/spec.md。
 */

/**
 * @param {object} value 粘贴里的键值对象
 * @param {{ field: string, where: string }} options field 字段名（env / headers），
 *   where 是定位文案（「条目 "box"」/「第 1 条注入条目」）
 * @returns {object} 去掉空键、键已 trim 的新对象
 */
export function normalizeKeyValueMap(value, { field, where }) {
  const normalized = {}
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = `${rawKey}`.trim()
    if (!key) {
      continue
    }
    if (key.includes('=') || /[\r\n]/.test(key)) {
      throw new Error(`${where}的 ${field} 键不能包含 = 或换行（"${key}"）`)
    }
    const entryValue = `${rawValue ?? ''}`
    if (/[\r\n]/.test(entryValue)) {
      throw new Error(`${where}的 ${field} 值不能包含换行（键 "${key}"）`)
    }
    normalized[key] = entryValue
  }
  return normalized
}
