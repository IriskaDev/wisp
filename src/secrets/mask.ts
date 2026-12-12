/**
 * 密钥掩码（design.md §4.3）。
 *
 * 规则（不允许更宽松）：
 *   - 长度 ≤ 8 → 固定 8 个星号
 *   - 长度 > 8 → 8 个星号 + 最后 4 个字符
 *   - 不返长度、不返完整前缀
 *
 * 单独放一个小模块，谁都能引用，又不把 SecretStore 的内部类型拖进来。
 */

export const SECRET_MASK_STARS = '********';

export function maskSecret(value: string): string {
  const chars = [...value];
  if (chars.length <= 8) return SECRET_MASK_STARS;
  return `${SECRET_MASK_STARS}${chars.slice(-4).join('')}`;
}

/** 掩码格式的严格校验（主进程投影时用；不接受任意字符串充当掩码）。 */
export function isSecretMaskFormat(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === SECRET_MASK_STARS) return true;
  return /^\*{8}[!-~]{4}$/.test(value);
}
