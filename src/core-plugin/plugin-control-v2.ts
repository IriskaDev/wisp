/**
 * Control-plane v2 RPC registrations for `PluginLoaderV2`:
 *   - `plugins.list`      -> `{ plugins: loader.list() }`
 *   - `plugins.enable`    -> `{ plugin }`
 *   - `plugins.disable`   -> `{ plugin }`
 *   - `plugins.configure` -> `{ plugin }`
 *
 * Enforces strict parameter validation (rejects unknown keys, non-string
 * `package`, non-object `config`, and non-JSON values) and returns a single
 * idempotent disposer for all 4 registrations.
 */

import type { ControlService, Json } from '@wisp/plugin-api';

import { WispError } from '../kernel/errors.js';
import { isPlainObject, requireExactKeys } from '../kernel/fsutil.js';
import type { PluginLoaderV2 } from './plugin-loader.js';

export const PLUGIN_CONTROL_V2_METHODS = [
  'plugins.list',
  'plugins.enable',
  'plugins.disable',
  'plugins.configure',
] as const;

export type PluginControlV2Method = (typeof PLUGIN_CONTROL_V2_METHODS)[number];

function assertParamsObject(
  params: unknown,
  allowedKeys: readonly string[],
  method: string,
): Record<string, unknown> {
  if (!isPlainObject(params)) {
    throw new WispError('INVALID_PARAMS', `${method} 的参数必须是对象`, { method });
  }
  try {
    requireExactKeys(params, allowedKeys, method);
  } catch (err: unknown) {
    throw new WispError(
      'INVALID_PARAMS',
      err instanceof Error ? err.message : String(err),
      { method },
    );
  }
  return params;
}

function requirePackageParam(params: Record<string, unknown>, method: string): string {
  const pkg = params['package'];
  if (
    typeof pkg !== 'string' ||
    pkg.trim() === '' ||
    pkg !== pkg.trim() ||
    /[\0\r\n]/.test(pkg)
  ) {
    throw new WispError(
      'INVALID_PARAMS',
      `${method} 的 package 参数必须是非空字符串`,
      { method, field: 'package' },
    );
  }
  return pkg;
}

function assertValidJson(value: unknown, pointer: string, method: string): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new WispError(
        'INVALID_PARAMS',
        `${method} 的 config 在 ${pointer} 处包含非法非有限数值`,
        { method, path: pointer },
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => assertValidJson(item, `${pointer}/${idx}`, method));
  }
  if (isPlainObject(value)) {
    const out: Record<string, Json> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) {
        throw new WispError(
          'INVALID_PARAMS',
          `${method} 的 config 在 ${pointer}/${k} 处包含非法 undefined 值`,
          { method, path: `${pointer}/${k}` },
        );
      }
      out[k] = assertValidJson(v, `${pointer}/${k}`, method);
    }
    return out;
  }
  throw new WispError(
    'INVALID_PARAMS',
    `${method} 的 config 在 ${pointer} 处包含非 JSON 值`,
    { method, path: pointer },
  );
}

function requireConfigParam(
  params: Record<string, unknown>,
  method: string,
): Record<string, Json> {
  const raw = params['config'];
  if (!isPlainObject(raw)) {
    throw new WispError(
      'INVALID_PARAMS',
      `${method} 的 config 参数必须是 JSON 对象`,
      { method, field: 'config' },
    );
  }
  return assertValidJson(raw, '', method) as Record<string, Json>;
}

/**
 * Register the 4 `plugins.*` v2 control-plane RPC methods onto `ctx.control`
 * and return a single idempotent disposer that removes all 4 registrations.
 */
export function registerPluginControlV2(
  ctx: { readonly control: ControlService },
  loader: PluginLoaderV2,
): () => void {
  const disposers: Array<() => void> = [];

  const cleanupAll = (): void => {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        dispose?.();
      } catch {
        /* ignore individual disposer errors */
      }
    }
  };

  try {
    disposers.push(
      ctx.control.register('plugins.list', (params) => {
        assertParamsObject(params, [], 'plugins.list');
        return { plugins: loader.list() };
      }),
    );

    disposers.push(
      ctx.control.register('plugins.enable', async (params) => {
        const p = assertParamsObject(params, ['package'], 'plugins.enable');
        const pkg = requirePackageParam(p, 'plugins.enable');
        const plugin = await loader.enable(pkg);
        return { plugin };
      }),
    );

    disposers.push(
      ctx.control.register('plugins.disable', async (params) => {
        const p = assertParamsObject(params, ['package'], 'plugins.disable');
        const pkg = requirePackageParam(p, 'plugins.disable');
        const plugin = await loader.disable(pkg);
        return { plugin };
      }),
    );

    disposers.push(
      ctx.control.register('plugins.configure', async (params) => {
        const p = assertParamsObject(params, ['package', 'config'], 'plugins.configure');
        const pkg = requirePackageParam(p, 'plugins.configure');
        const config = requireConfigParam(p, 'plugins.configure');
        const plugin = await loader.configure(pkg, config);
        return { plugin };
      }),
    );
  } catch (err: unknown) {
    cleanupAll();
    throw err;
  }

  let disposed = false;
  return (): void => {
    if (disposed) return;
    disposed = true;
    cleanupAll();
  };
}
