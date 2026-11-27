// 身份与权限：全项目唯一的店员 / 店主校验实现，其他模块都从这里引用。
const { C, bad, getDoc, getAll } = require('./common');

/** 当前所有店员（role=admin） */
const admins = () => getAll(C('users').where({ role: 'admin' }));

/**
 * 店主是店里唯一能「移除别的店员、看和换邀请码、把店主交给别人、操作资金」的人。
 * 第一个成为店员的人就是店主；老数据里还没有标记时，最早加入的那位算店主，并顺手补上标记。
 */
async function ownerOf(list) {
  let owner = list.find((u) => u.owner);
  if (!owner && list.length) {
    owner = [...list].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
    await C('users')
      .doc(owner._id)
      .update({ data: { owner: true } });
  }
  return owner || null;
}

async function isAdmin(openid) {
  if (!openid) return false;
  const u = await getDoc('users', openid);
  return !!u && u.role === 'admin';
}

async function requireAdmin(openid) {
  if (!(await isAdmin(openid))) bad('没有管理权限', 403);
}

async function requireOwner(openid) {
  const owner = await ownerOf(await admins());
  if (!openid || !owner || owner._id !== openid) bad('只有店主可以操作', 403);
}

module.exports = { admins, ownerOf, isAdmin, requireAdmin, requireOwner };
