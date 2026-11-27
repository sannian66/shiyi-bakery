const crypto = require('crypto');
const { C, _, now, txn, txGet, getSettings, bad, str, trustedDoc, logError } = require('./common');
const { requireAdmin, requireOwner } = require('./auth'); // 店员/店主判断统一在 lib/auth.js（评审2 P2-8）

const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const random = (bytes = 24) => crypto.randomBytes(bytes).toString('hex');
const PAIR_TTL = 5 * 60e3;
const LEASE_TTL = 5 * 60e3;
const queueId = (deviceId) => 'label-queue-' + deviceId;
const orderLockId = (orderId) => 'label-order-' + hash(orderId).slice(0, 40);
const { hasFinancialLock: locks } = require('./order-model'); // 资金锁判断统一在 order-model（RC5）
const statusAllowed = (o) => o && !o.archived && ['paid', 'shipped', 'completed'].includes(o.status) && !locks(o);
const read = txGet; // 只有「不存在」当 null，其余异常让事务失败（C12）
/** 评审5 P2-1：配对/鉴权时读店主文档，小程序端写入的（带 _openid）不认。 */
const readOwner = async (tx, id) => trustedDoc(await read(tx, 'users', id));
async function readQueue(tx, deviceId) {
  const q = await read(tx, 'counters', queueId(deviceId));
  return { jobIds: q && Array.isArray(q.jobIds) ? q.jobIds : [], activeJobId: (q && q.activeJobId) || '' };
}
const publicDevice = (d) => ({ id: d._id, name: d.name, lastSeenAt: d.lastSeenAt || 0, createdAt: d.createdAt });
const publicJob = (j) => ({
  id: j._id,
  orderId: j.orderId,
  orderNo: j.orderNo,
  deviceId: j.deviceId,
  deviceName: j.deviceName,
  status: j.status,
  createdAt: j.createdAt,
  updatedAt: j.updatedAt,
  labelCount: j.labelCount,
  mock: !!(j.payload && j.payload.mock),
  error: j.error || '',
});

function snapshot(o, shopName) {
  if (!statusAllowed(o)) bad('请在订单付款且改单、退款处理完成后打印标签');
  const labels = [];
  for (const item of o.items || []) {
    const qty = Math.max(0, Number(item.qty) - Number(item.refundedQty || 0));
    if (!Number.isSafeInteger(qty) || qty > 200 || labels.length + qty > 200) bad('每次最多打印200张商品标签');
    for (let i = 1; i <= qty; i++)
      labels.push({
        name: str(item.name, 100) || '商品',
        skuName: str(item.skuName, 100),
        copyIndex: i,
        copyCount: qty,
      });
  }
  if (!labels.length) bad('订单没有可打印的商品');
  return {
    shopName: str(shopName, 60),
    orderNo: str(o.orderNo, 80),
    mock: !!o.mock || o.transactionId === 'MOCK',
    labels,
    paper: { widthMm: 40, heightMm: 30 },
  };
}
const fingerprint = (payload) => hash(JSON.stringify(payload));

async function createLabelPrinterPair(openid, { name }) {
  await requireOwner(openid);
  name = str(name, 40);
  if (!name) bad('请填写店内电脑名称');
  const code = crypto.randomBytes(5).toString('hex').slice(0, 8).toUpperCase();
  const t = now();
  await txn(async (tx) => {
    const last = await read(tx, 'counters', 'label-pair-owner');
    if (last && last.at > t - 10e3) bad('请稍后再生成配对码');
    const registry = await read(tx, 'settings', 'label-printers');
    if (registry && registry.deviceIds.length >= 5) bad('最多连接5台打印电脑，请先移除不用的设备');
    await tx
      .collection('label_printer_pairs')
      .doc(hash(code))
      .set({ data: { ownerId: openid, name, createdAt: t, expiresAt: t + PAIR_TTL, usedAt: 0 } });
    await tx
      .collection('counters')
      .doc('label-pair-owner')
      .set({ data: { at: t } });
  });
  return { code, expiresAt: t + PAIR_TTL };
}

// 配对失败限流（评审2 P3-7）：按 IP 散列到固定 64 个计数文档（数量有上限，不随来访 IP 增长）；
// 同一桶 1 小时内输错 5 次锁 15 分钟。店主生成新配对码时，之前的失败计数作废——即使平台看到的是网关 IP、
// 别人输错把桶锁住，店主重新生成一次配对码即可配对。配对码 32 位随机、5 分钟过期，限流只防滥用，不是唯一防线。
const LIMITER_SHARDS = 64;
const PAIR_LOCK_MS = 15 * 60e3;
// 评审5 P3-3：取不到平台 IP（printBridge 没拿到 CLIENTIP / 来源头，或未核对密钥的测试环境）时不再全部挤进同一个桶
// （否则任何人连输 5 次就能把店主锁住）：改按“当前这一代配对码”计数（counters/label-pair-noip，店主生成新码即清零），
// 不锁人、输对的配对码照常通过；同一代输错达到 NOIP_ALERT_FAILS 次写一次 errors 告警（scope=label-pair）。
// 配对码 32 位随机、5 分钟过期、一次性，猜中概率可忽略，不靠锁兜底。
const NOIP_ID = 'label-pair-noip';
const NOIP_ALERT_FAILS = 20;
const knownIp = (ip) => typeof ip === 'string' && !!ip && ip !== 'unknown' && ip !== 'untrusted';
const limiterIdOf = (clientIp) => 'label-pair-ip-' + (parseInt(hash(clientIp).slice(0, 8), 16) % LIMITER_SHARDS);
async function pairDevice({ code }, clientIp) {
  const t = now(),
    limiterId = knownIp(clientIp) ? limiterIdOf(clientIp) : NOIP_ID;
  const deviceId = 'LP' + random(12),
    token = random(32);
  const result = await txn(async (tx) => {
    const lastPair = await read(tx, 'counters', 'label-pair-owner');
    const stored = await read(tx, 'counters', limiterId);
    const previous = stored && !(lastPair && lastPair.at > stored.at) ? stored : null; // 店主新生成配对码后旧失败作废
    if (limiterId !== NOIP_ID && previous && previous.lockedUntil > t)
      return { error: '配对失败次数过多，请15分钟后重试，或让店主重新生成配对码' };
    const pair = await read(tx, 'label_printer_pairs', hash(str(code, 16).toUpperCase()));
    const owner = pair && (await readOwner(tx, pair.ownerId));
    const registry = (await read(tx, 'settings', 'label-printers')) || { deviceIds: [] };
    if (
      !pair ||
      pair.usedAt ||
      pair.expiresAt <= t ||
      !owner ||
      owner.role !== 'admin' ||
      !owner.owner ||
      registry.deviceIds.length >= 5
    ) {
      const fails = previous && previous.at > t - 60 * 60e3 ? previous.fails + 1 : 1;
      if (limiterId === NOIP_ID) {
        await tx
          .collection('counters')
          .doc(NOIP_ID)
          .set({ data: { at: t, fails, lockedUntil: 0 } });
        return { error: '配对码无效、已使用或已过期', noipAlert: fails === NOIP_ALERT_FAILS };
      }
      await tx
        .collection('counters')
        .doc(limiterId)
        .set({ data: { at: t, fails, lockedUntil: fails >= 5 ? t + PAIR_LOCK_MS : 0 } });
      return { error: '配对码无效、已使用或已过期' };
    }
    await tx
      .collection('label_printers')
      .doc(deviceId)
      .set({
        data: {
          name: pair.name,
          ownerId: pair.ownerId,
          tokenHash: hash(token),
          createdAt: t,
          lastSeenAt: t,
          revokedAt: 0,
        },
      });
    await tx
      .collection('settings')
      .doc('label-printers')
      .set({ data: { deviceIds: [...registry.deviceIds, deviceId] } });
    await tx
      .collection('counters')
      .doc(queueId(deviceId))
      .set({ data: { jobIds: [], activeJobId: '' } });
    await tx
      .collection('label_printer_pairs')
      .doc(pair._id)
      .update({ data: { usedAt: t } });
    await tx
      .collection('counters')
      .doc(limiterId)
      .set({ data: { at: t, fails: 0, lockedUntil: 0 } });
    return { deviceId, token };
  });
  if (result.noipAlert)
    await logError(
      'label-pair',
      NOIP_ID,
      new Error('取不到来访 IP 时配对码输错已达 ' + NOIP_ALERT_FAILS + ' 次，可能有人在乱试'),
      {
        action: 'labelPair',
      },
    );
  if (result.error) bad(result.error, 403);
  return result;
}

async function authenticateDevice(tx, deviceId, token) {
  const d = await read(tx, 'label_printers', str(deviceId, 60));
  const supplied = hash(str(token, 100));
  if (!d || d.revokedAt || !d.tokenHash || !crypto.timingSafeEqual(Buffer.from(d.tokenHash), Buffer.from(supplied)))
    bad('打印电脑尚未配对或已被移除', 403);
  const owner = await readOwner(tx, d.ownerId);
  if (!owner || owner.role !== 'admin' || !owner.owner) bad('打印电脑授权已失效，请店主重新配对', 403);
  return d;
}

// 超时代表可能已出纸，绝不自动重新派发同一个任务。
const LEASE_EXPIRED_ERROR = '电脑处理超时，请现场核对后再决定复打';
/** 维护任务（评审2 P3-15）：把租约已过期仍在“打印中”的任务改为待核对。读接口不再写库。 */
async function expireLeases() {
  const t = now();
  const r = await C('label_print_jobs')
    .where({ status: 'printing', leaseUntil: _.lt(t) })
    .update({ data: { status: 'uncertain', updatedAt: t, error: LEASE_EXPIRED_ERROR } });
  return { expired: (r && r.stats && r.stats.updated) || 0 };
}
/** 列表展示时按当前时间推算：租约已过期的“打印中”显示为待核对（不写库，维护任务或电脑下次领取时落库）。 */
const viewJob = (j, t) =>
  j.status === 'printing' && j.leaseUntil < t ? { ...j, status: 'uncertain', error: LEASE_EXPIRED_ERROR } : j;

async function labelPrintJobs(openid, { orderId } = {}) {
  await requireAdmin(openid);
  const t = now();
  const devices = (await C('label_printers').where({ revokedAt: 0 }).orderBy('createdAt', 'asc').limit(5).get()).data;
  const q = orderId ? { orderId: str(orderId, 100) } : {};
  const jobs = (await C('label_print_jobs').where(q).orderBy('createdAt', 'desc').limit(50).get()).data;
  const serviceUrl = require('../shop.config').LABEL_PRINT_SERVICE_URL || '';
  return { serviceUrl, devices: devices.map(publicDevice), jobs: jobs.map((j) => publicJob(viewJob(j, t))) };
}

async function createLabelPrintJob(openid, { orderId, deviceId, requestId }) {
  await requireAdmin(openid);
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(String(requestId || ''))) bad('请重新发起打印');
  orderId = str(orderId, 100);
  deviceId = str(deviceId, 60);
  if (!orderId || !deviceId) bad('请选择订单和打印电脑');
  const id = 'LJ' + hash(openid + ':' + requestId).slice(0, 40),
    settings = await getSettings(),
    t = now();
  return txn(async (tx) => {
    const existing = await read(tx, 'label_print_jobs', id);
    if (existing) {
      if (existing.orderId !== orderId || existing.deviceId !== deviceId) bad('打印请求已用于另一订单或电脑');
      return publicJob(existing);
    }
    const d = await read(tx, 'label_printers', deviceId);
    if (!d || d.revokedAt) bad('打印电脑尚未配对或已被移除');
    const owner = await readOwner(tx, d.ownerId);
    if (!owner || owner.role !== 'admin' || !owner.owner) bad('打印电脑授权已失效');
    const o = await read(tx, 'orders', orderId),
      payload = snapshot(o, settings.shopName);
    const lock = await read(tx, 'counters', orderLockId(orderId));
    const active = lock && lock.jobId ? await read(tx, 'label_print_jobs', lock.jobId) : null;
    if (active && ['queued', 'printing'].includes(active.status)) bad('这单已有等待或正在打印的任务，请先核对原任务');
    const queue = await readQueue(tx, deviceId);
    if (queue.jobIds.length >= 50) bad('电脑已有50个待打印任务，请先处理');
    const j = {
      orderId,
      orderNo: payload.orderNo,
      deviceId,
      deviceName: d.name,
      requestId,
      createdBy: openid,
      status: 'queued',
      createdAt: t,
      updatedAt: t,
      labelCount: payload.labels.length,
      payload,
      snapshotHash: fingerprint(payload),
      error: '',
    };
    await tx.collection('label_print_jobs').doc(id).set({ data: j });
    await tx
      .collection('counters')
      .doc(orderLockId(orderId))
      .set({ data: { jobId: id } });
    await tx
      .collection('counters')
      .doc(queueId(deviceId))
      .set({ data: { ...queue, jobIds: [...queue.jobIds, id] } });
    return publicJob({ ...j, _id: id });
  });
}

async function cancelLabelPrintJob(openid, { id }) {
  await requireAdmin(openid);
  return txn(async (tx) => {
    const j = await read(tx, 'label_print_jobs', str(id, 60));
    if (!j) bad('打印任务不存在');
    if (!['queued', 'failed'].includes(j.status)) bad('任务可能已提交打印，请现场核对，不能直接取消');
    await tx
      .collection('label_print_jobs')
      .doc(j._id)
      .update({ data: { status: 'cancelled', updatedAt: now(), cancelledBy: openid } });
    return { ok: true };
  });
}

async function revokeLabelPrinter(openid, { deviceId }) {
  await requireOwner(openid);
  return txn(async (tx) => {
    const d = await read(tx, 'label_printers', str(deviceId, 60));
    if (!d) bad('打印电脑不存在');
    const t = now();
    const registry = (await read(tx, 'settings', 'label-printers')) || { deviceIds: [] };
    const queue = await readQueue(tx, d._id);
    await tx
      .collection('label_printers')
      .doc(d._id)
      .update({ data: { revokedAt: t, tokenHash: '', revokedBy: openid } });
    for (const id of [...queue.jobIds, queue.activeJobId].filter(Boolean)) {
      const j = await read(tx, 'label_print_jobs', id);
      if (j && ['queued', 'printing'].includes(j.status))
        await tx
          .collection('label_print_jobs')
          .doc(id)
          .update({
            data: {
              status: j.status === 'queued' ? 'cancelled' : 'uncertain',
              updatedAt: t,
              error: '打印电脑已移除，请现场核对出纸情况',
            },
          });
    }
    await tx
      .collection('settings')
      .doc('label-printers')
      .set({ data: { deviceIds: registry.deviceIds.filter((id) => id !== d._id) } });
    await tx
      .collection('counters')
      .doc(queueId(d._id))
      .set({ data: { jobIds: [], activeJobId: '' } });
    return { ok: true };
  });
}

async function claimJob({ deviceId, token }) {
  const settings = await getSettings(),
    t = now();
  return txn(async (tx) => {
    const d = await authenticateDevice(tx, deviceId, token);
    const queue = await readQueue(tx, d._id);
    await tx
      .collection('label_printers')
      .doc(d._id)
      .update({ data: { lastSeenAt: t } });
    if (queue.activeJobId) {
      const active = await read(tx, 'label_print_jobs', queue.activeJobId);
      if (active && active.status === 'printing' && active.leaseUntil > t) return { job: null };
      if (active && active.status === 'printing')
        await tx
          .collection('label_print_jobs')
          .doc(active._id)
          .update({ data: { status: 'uncertain', updatedAt: t, error: LEASE_EXPIRED_ERROR } });
      queue.activeJobId = '';
    }
    let pending;
    while (queue.jobIds.length) {
      const j = await read(tx, 'label_print_jobs', queue.jobIds.shift());
      if (j && j.status === 'queued') {
        pending = j;
        break;
      }
    }
    if (!pending) {
      await tx.collection('counters').doc(queueId(d._id)).set({ data: queue });
      return { job: null };
    }
    const o = await read(tx, 'orders', pending.orderId);
    // 评审3 P3-13：订单已不能打印时把原因写进任务（原来吞掉异常，只剩笼统的“已变化”）。
    let current,
      why = '';
    try {
      current = snapshot(o, settings.shopName);
    } catch (e) {
      why = String((e && e.message) || '').slice(0, 80);
    }
    if (!current || fingerprint(current) !== pending.snapshotHash) {
      await tx
        .collection('label_print_jobs')
        .doc(pending._id)
        .update({
          data: {
            status: 'cancelled',
            updatedAt: t,
            error: why ? '订单已不能打印：' + why : '订单或店名已变化，请核对后重新打印',
          },
        });
      await tx.collection('counters').doc(queueId(d._id)).set({ data: queue });
      return { job: null };
    }
    const leaseToken = random(),
      leaseUntil = t + LEASE_TTL;
    await tx
      .collection('label_print_jobs')
      .doc(pending._id)
      .update({ data: { status: 'printing', leaseToken, leaseUntil, updatedAt: t } });
    await tx
      .collection('counters')
      .doc(queueId(d._id))
      .set({ data: { ...queue, activeJobId: pending._id } });
    return { job: { id: pending._id, leaseToken, leaseUntil, payload: pending.payload } };
  });
}

async function acknowledgeJob({ deviceId, token, jobId, leaseToken, status, error }) {
  if (!['spooled', 'failed', 'uncertain'].includes(status)) bad('打印结果无效');
  return txn(async (tx) => {
    const d = await authenticateDevice(tx, deviceId, token),
      j = await read(tx, 'label_print_jobs', str(jobId, 60));
    if (!j || j.deviceId !== d._id || !leaseToken || j.leaseToken !== leaseToken) bad('打印任务凭证无效', 403);
    if (j.status === status) return { ok: true };
    if (!['printing', 'uncertain'].includes(j.status)) bad('打印任务已结束，请刷新');
    if (j.status === 'uncertain' && status === 'failed') bad('结果不确定的任务不能标为未打印');
    await tx
      .collection('label_print_jobs')
      .doc(j._id)
      .update({
        data: { status, updatedAt: now(), error: status === 'spooled' ? '' : str(error, 150) || '请现场核对打印机' },
      });
    return { ok: true };
  });
}

async function bridge(data, clientIp) {
  if (data.action === 'pair') return pairDevice(data, clientIp);
  if (data.action === 'claim') return claimJob(data);
  if (data.action === 'ack') return acknowledgeJob(data);
  bad('未知打印操作', 404);
}

module.exports = {
  createLabelPrinterPair,
  labelPrintJobs,
  createLabelPrintJob,
  cancelLabelPrintJob,
  revokeLabelPrinter,
  bridge,
  expireLeases,
  limiterIdOf,
  LIMITER_SHARDS,
};
