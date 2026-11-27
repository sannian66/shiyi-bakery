// 满减、同城配送距离、金额分摊 —— 纯计算，不读写数据库
const { bad, int } = require('./common');

const R = 6371000;
const toRad = (d) => (Number(d) * Math.PI) / 180;

/** 两点直线距离（米）。只用来判断同城/邮寄和算配送费，实际路线以骑手为准 */
function distanceM(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}

const yuan = (fen) => {
  const y = Math.round(fen) / 100;
  return Number.isInteger(y) ? String(y) : y.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};

/**
 * 满减：只取优惠最多的一档（同额时取门槛更高的）。
 * 只按商品金额判断，运费不参与；没有命中返回 null。
 */
function fullReduceOf(goods, tiers) {
  if (!Array.isArray(tiers) || !tiers.length || goods <= 0) return null;
  let best = null;
  for (const t of tiers) {
    const over = int(t && t.over);
    const off = int(t && t.off);
    if (over <= 0 || off <= 0 || goods < over) continue;
    if (!best || off > best.reduce || (off === best.reduce && over > best.threshold)) {
      best = { threshold: over, reduce: Math.min(off, goods) };
    }
  }
  if (!best) return null;
  return { ...best, label: `满 ${yuan(best.threshold)} 减 ${yuan(best.reduce)}` };
}

/**
 * 同城配送报价。
 * 返回 { available, inRange, distanceM, maxM, fee, originalFee, waived }。
 * 店铺没设位置、没配阶梯时 available=false，调用方应改用邮寄。
 */
function quoteDelivery({ goods, lat, lng, settings }) {
  const origin = { lat: Number(settings.latitude) || 0, lng: Number(settings.longitude) || 0 };
  if (!origin.lat || !origin.lng) return { available: false, reason: 'no-origin' };
  const dest = { lat: Number(lat), lng: Number(lng) };
  if (
    !Number.isFinite(dest.lat) ||
    !Number.isFinite(dest.lng) ||
    Math.abs(dest.lat) > 90 ||
    Math.abs(dest.lng) > 180 ||
    (!dest.lat && !dest.lng)
  ) {
    bad('请在地图上选择收货位置');
  }
  const tiers = Array.isArray(settings.deliveryTiers) ? settings.deliveryTiers : [];
  if (!tiers.length) return { available: false, reason: 'no-tiers' };

  // 每 100 米取整：站在档位边界上不会因为几米抖动来回变价
  const distance = Math.ceil(distanceM(origin, dest) / 100) * 100;
  const maxM = int(settings.deliveryMaxM) || tiers[tiers.length - 1].maxM;
  const tier = tiers.find((t) => distance <= int(t.maxM));
  if (!tier || distance > maxM) return { available: true, inRange: false, distanceM: distance, maxM };

  const originalFee = int(tier.fee);
  const free = int(settings.deliveryFreeOver) > 0 && goods >= int(settings.deliveryFreeOver);
  return {
    available: true,
    inRange: true,
    distanceM: distance,
    maxM: int(tier.maxM),
    originalFee,
    fee: free ? 0 : originalFee,
    waived: free,
  };
}

/** 把整单满减按商品金额比例分摊到每一行，保证加起来正好等于 discount（余数给最后一行） */
function splitDiscount(lines, discount) {
  const d = Math.max(0, int(discount));
  if (!d || !lines.length) return lines.map(() => 0);
  const amounts = lines.map((l) => l.price * l.qty);
  const total = amounts.reduce((s, a) => s + a, 0);
  if (total <= 0) return lines.map(() => 0);
  const off = Math.min(d, total);
  // 最大余数法：先按比例向下取整，再把剩余的分按小数部分从大到小逐分补上，且每行不超过自身金额（不出现负实付）
  const shares = amounts.map((a) => Math.min(a, Math.floor((a * off) / total)));
  let left = off - shares.reduce((s, x) => s + x, 0);
  const order = amounts
    .map((a, i) => ({ i, frac: (a * off) / total - Math.floor((a * off) / total), a }))
    .sort((x, y) => y.frac - x.frac || y.a - x.a);
  while (left > 0) {
    let moved = false;
    for (const { i } of order) {
      if (!left) break;
      if (shares[i] < amounts[i]) {
        shares[i]++;
        left--;
        moved = true;
      }
    }
    if (!moved) break;
  }
  return shares;
}

module.exports = { distanceM, fullReduceOf, quoteDelivery, splitDiscount, yuan };
