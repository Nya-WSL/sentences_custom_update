// 权限判定：群主/管理员 + 可配置白名单。
//
// OneBot 的 role 取值（owner/admin/member）在 qq-agent-maintained 的文档与源码里
// 都没有证据（grep 全仓零读取），所以这里做三件事防御：
//   ① owner/admin 都认，别只认一个；
//   ② 查失败（接口不支持/超时）不直接拒绝，退到白名单判定；
//   ③ 全部失败才拒绝，并回一句可行动的提示。

const ADMIN_ROLES = new Set(['owner', 'admin']);

export function parseWhitelist(value) {
  if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean);
  return String(value ?? '')
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * @param {object} ctx 工具收到的 ctx
 * @param {{whitelist?: string[], qq?: string, requireGroup?: boolean}} opts
 *   qq 由调用方传（ctx 上没有 senderId 字段，得从 session.trigger 里取）
 * @returns {Promise<{ok: boolean, via: string, reason?: string}>}
 */
export async function checkPermission(ctx, { whitelist = [], qq: qqIn = '', requireGroup = true } = {}) {
  const qq = String(qqIn || '');

  // 白名单与身份无关，先判：这是唯一在私聊也能生效的授权
  if (qq && whitelist.includes(qq)) return { ok: true, via: 'whitelist' };

  if (ctx.kind !== 'group') {
    return {
      ok: false,
      via: 'none',
      reason: requireGroup
        ? '这个操作只能在群里做（私聊拿不到你的群身份，也就判断不了权限）'
        : '这个操作需要群权限'
    };
  }

  const groupId = Number(ctx.chatId);
  const userId = Number(qq);
  if (!Number.isInteger(groupId) || groupId <= 0 || !Number.isInteger(userId) || userId <= 0) {
    return { ok: false, via: 'none', reason: '拿不到有效的群号或 QQ 号，已拒绝' };
  }

  try {
    const info = await ctx.onebot.call('get_group_member_info', {
      group_id: groupId,
      user_id: userId,
      no_cache: true
    });
    const role = String(info?.role ?? '').toLowerCase();
    if (ADMIN_ROLES.has(role)) return { ok: true, via: 'role', role };
    return { ok: false, via: 'role', role, reason: '这个操作只有群主或管理员能用' };
  } catch (error) {
    // 接口不可用不是用户的错，但也不能放行
    return {
      ok: false,
      via: 'error',
      reason: `查不到你的群身份（${error?.message ?? error}），已拒绝；可让管理员把你的 QQ 加进白名单`
    };
  }
}
