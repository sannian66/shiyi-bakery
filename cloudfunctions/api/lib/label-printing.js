const crypto = require('crypto');
const { C, _, now, txn, getDoc, getSettings, bad, str } = require('./common');

const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const random = (bytes = 24) => crypto.randomBytes(bytes).toString('hex');
const PAIR_TTL = 5 * 60e3;
const LEASE_TTL = 5 * 60e3;
const queueId = (deviceId) => 'label-queue-' + deviceId;
const orderLockId = (orderId) => 'label-order-' + hash(orderId).slice(0, 40);
const locks = (o) =>
  !!(
    o.financialLock ||
    o.pendingChangeId ||
    o.pendingRefundId ||
    o.changeLock ||
    o.refundLock ||
    o.activeChangeId ||
    o.activeRefundId
  );
const statusAllowed = (o) => o && !o.archived && ['paid', 'shipped', 'completed'].includes(o.status) && !locks(o);
const { requireAdmin, requireOwner } = require('./auth');
async function read(tx, collection, id) {
  try {
    return (await tx.collection(collection).doc(id).get()).data;
  } catch (_) {
    return null;
  }
}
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
        name: str(item.name, 80) || '商品',
        skuName: str(item.skuName, 80),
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

async function pairDevice({ code }, clientIp) {
  const t = now(),
    limiterId = 'label-pair-ip-' + hash(clientIp || 'unknown').slice(0, 32);
  const deviceId = 'LP' + random(12),
    token = random(32);
  const result = await txn(async (tx) => {
    const previous = await read(tx, 'counters', limiterId);
    if (previous && previous.lockedUntil > t) return { error: '配对失败次数过多，请一小时后重试' };
    const pair = await read(tx, 'label_printer_pairs', hash(str(code, 16).toUpperCase()));
    const owner = pair && (await read(tx, 'users', pair.ownerId));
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
      await tx
        .collection('counters')
        .doc(limiterId)
        .set({ data: { at: t, fails, lockedUntil: fails >= 5 ? t + 60 * 60e3 : 0 } });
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
  if (result.error) bad(result.error, 403);
  return result;
}

async function authenticateDevice(tx, deviceId, token) {
  const d = await read(tx, 'label_printers', str(deviceId, 60));
  const supplied = hash(str(token, 100));
  if (!d || d.revokedAt || !d.tokenHash || !crypto.timingSafeEqual(Buffer.from(d.tokenHash), Buffer.from(supplied)))
    bad('打印电脑尚未配对或已被移除', 403);
  const owner = await read(tx, 'users', d.ownerId);
  if (!owner || owner.role !== 'admin' || !owner.owner) bad('打印电脑授权已失效，请店主重新配对', 403);
  return d;
}

async function labelPrintJobs(openid, { orderId } = {}) {
  await requireAdmin(openid);
  const t = now();
  // 超时代表可能已出纸，绝不自动重新派发同一个任务。
  await C('label_print_jobs')
    .where({ status: 'printing', leaseUntil: _.lt(t) })
    .update({ data: { status: 'uncertain', updatedAt: t, error: '电脑处理超时，请现场核对后再决定复打' } });
  const devices = (await C('label_printers').where({ revokedAt: 0 }).orderBy('createdAt', 'asc').limit(5).get()).data;
  const q = orderId ? { orderId: str(orderId, 100) } : {};
  const jobs = (await C('label_print_jobs').where(q).orderBy('createdAt', 'desc').limit(50).get()).data;
  const serviceUrl = require('../shop.config').LABEL_PRINT_SERVICE_URL || '';
  return { serviceUrl, devices: devices.map(publicDevice), jobs: jobs.map(publicJob) };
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
    const owner = await read(tx, 'users', d.ownerId);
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
    const queue = await readQueue(tx, j.deviceId);
    if (queue.jobIds.includes(j._id)) {
      await tx
        .collection('counters')
        .doc(queueId(j.deviceId))
        .set({ data: { ...queue, jobIds: queue.jobIds.filter((x) => x !== j._id) } });
    }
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

const LAST_SEEN_THROTTLE_MS = 3 * 60e3;

async function claimJob({ deviceId, token }) {
  const t = now();
  const cleanDeviceId = str(deviceId, 60);
  const supplied = hash(str(token, 100));
  // 空队列快速路径：先做轻量只读检查，避免每次空轮询都开事务写库烧爆资源点
  const [dSnap, qSnap] = await Promise.all([
    getDoc('label_printers', cleanDeviceId),
    getDoc('counters', queueId(cleanDeviceId)),
  ]);
  if (
    !dSnap ||
    dSnap.revokedAt ||
    !dSnap.tokenHash ||
    !crypto.timingSafeEqual(Buffer.from(dSnap.tokenHash), Buffer.from(supplied))
  )
    bad('打印电脑尚未配对或已被移除', 403);
  const ownerSnap = await getDoc('users', dSnap.ownerId);
  if (!ownerSnap || ownerSnap.role !== 'admin' || !ownerSnap.owner) bad('打印电脑授权已失效，请店主重新配对', 403);
  const fastJobIds = Array.isArray(qSnap && qSnap.jobIds) ? qSnap.jobIds : [];
  const fastActiveId = String((qSnap && qSnap.activeJobId) || '');
  if (!fastJobIds.length && !fastActiveId) {
    if (!dSnap.lastSeenAt || t - dSnap.lastSeenAt >= LAST_SEEN_THROTTLE_MS) {
      await C('label_printers')
        .doc(cleanDeviceId)
        .update({ data: { lastSeenAt: t } })
        .catch(() => {});
    }
    return { job: null };
  }
  const settings = await getSettings();
  return txn(async (tx) => {
    const d = await authenticateDevice(tx, deviceId, token);
    const queue = await readQueue(tx, d._id);
    if (!d.lastSeenAt || t - d.lastSeenAt >= LAST_SEEN_THROTTLE_MS) {
      await tx
        .collection('label_printers')
        .doc(d._id)
        .update({ data: { lastSeenAt: t } });
    }
    let queueDirty = false;
    if (queue.activeJobId) {
      const active = await read(tx, 'label_print_jobs', queue.activeJobId);
      if (active && active.status === 'printing' && active.leaseUntil > t) return { job: null };
      if (active && active.status === 'printing')
        await tx
          .collection('label_print_jobs')
          .doc(active._id)
          .update({ data: { status: 'uncertain', updatedAt: t, error: '电脑处理超时，请现场核对后再决定复打' } });
      queue.activeJobId = '';
      queueDirty = true;
    }
    let pending;
    while (queue.jobIds.length) {
      queueDirty = true;
      const j = await read(tx, 'label_print_jobs', queue.jobIds.shift());
      if (j && j.status === 'queued') {
        pending = j;
        break;
      }
    }
    if (!pending) {
      if (queueDirty) await tx.collection('counters').doc(queueId(d._id)).set({ data: queue });
      return { job: null };
    }
    const o = await read(tx, 'orders', pending.orderId);
    let current;
    try {
      current = snapshot(o, settings.shopName);
    } catch (_) {}
    if (!current || fingerprint(current) !== pending.snapshotHash) {
      await tx
        .collection('label_print_jobs')
        .doc(pending._id)
        .update({ data: { status: 'cancelled', updatedAt: t, error: '订单或店名已变化，请核对后重新打印' } });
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
    if (j.status === 'uncertain' && status === 'failed') return { ok: true, status: 'uncertain' };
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
};
