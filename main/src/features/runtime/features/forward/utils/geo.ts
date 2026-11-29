/**
 * 坐标系纠偏 + 高德回链。
 *
 * QQ 的位置消息给的是 **GCJ-02**（国测局「火星坐标」），Telegram 的 venue/geo 按
 * **WGS-84** 解算。直接把 QQ 的经纬度发给 TG，地图上就落到 300~600 米外（Q2TG 用
 * `gcj2wgs()` 纠偏，见 research/q2tg/main/src/helpers/…）。
 *
 * 两条约定，别混：
 *   - **发给 TG 的 location** → `gcj02ToWgs84()` 的结果；
 *   - **正文里的高德链接** → 原始 GCJ 坐标（高德的 `uri.amap.com/marker` 吃的就是 GCJ，
 *     喂 WGS 反而会偏）。
 *
 * 纯函数，不碰 db / env / 网络，方便单测。
 */

/** 克拉索夫斯基椭球长半轴（GCJ-02 公式里的 `a`） */
const GCJ_A = 6378245.0
/** 第一偏心率平方 */
const GCJ_EE = 0.00669342162296594323

/** 中国大致的经纬度范围（GCJ-02 只在国内生效，境外 GCJ ≡ WGS）。 */
const CHINA_BOUNDS = {
  minLng: 73.66,
  maxLng: 135.05,
  minLat: 3.86,
  maxLat: 53.55,
} as const

export interface LatLng {
  latitude: number
  longitude: number
}

/**
 * 坐标是否落在「会被 GCJ-02 偏移」的范围内。
 *
 * 这是**粗判**（矩形包住中国），与业界 `out_of_china()` 一致：矩形外一律不转换。
 * 境外故意不转 —— 那边 QQ 给的本来就是 WGS，硬转反而制造新偏移。
 */
export function isInChina(latitude: number, longitude: number): boolean {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return false
  }
  return latitude > CHINA_BOUNDS.minLat
    && latitude < CHINA_BOUNDS.maxLat
    && longitude > CHINA_BOUNDS.minLng
    && longitude < CHINA_BOUNDS.maxLng
}

/** GCJ-02 的纬度偏移量（`x` = lng-105，`y` = lat-35） */
function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0
  ret += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0
  ret += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0
  return ret
}

/** GCJ-02 的经度偏移量（`x` = lng-105，`y` = lat-35） */
function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0
  ret += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0
  ret += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0
  return ret
}

/**
 * **GCJ-02 → WGS-84**（发给 Telegram 用这个）。
 *
 * 标准做法是「正向 wgs2gcj 之后取反向残差」：`wgs ≈ gcj - (gcj - wgs2gcj(gcj))`，
 * 一次迭代的误差在厘米级，够地图肉眼分辨（Q2TG 走的也是这一档）。
 *
 * 超出中国范围 / 非有限数 → **原值返回**：境外没有 GCJ 偏移，转换只会引入偏移；
 * `NaN` 也不该被算成 `NaN`（发送侧靠 `== null` 拦不住 NaN）。
 */
export function gcj02ToWgs84(latitude: number, longitude: number): LatLng {
  if (!isInChina(latitude, longitude)) {
    return { latitude, longitude }
  }

  const dLat = transformLat(longitude - 105.0, latitude - 35.0)
  const dLng = transformLng(longitude - 105.0, latitude - 35.0)

  const radLat = latitude / 180.0 * Math.PI
  let magic = Math.sin(radLat)
  magic = 1 - GCJ_EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)

  const deltaLat = (dLat * 180.0) / ((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic) * Math.PI)
  const deltaLng = (dLng * 180.0) / (GCJ_A / sqrtMagic * Math.cos(radLat) * Math.PI)

  // gcj = wgs + delta  ⇒  wgs = gcj - delta（delta 用 gcj 点的公式近似）
  return {
    latitude: latitude - deltaLat,
    longitude: longitude - deltaLng,
  }
}

/** 经纬度定长小数字符串：高德链接里 6 位小数 ≈ 0.1 米，再多就是噪音。 */
function fixed6(value: number): string {
  return Number.isFinite(value) ? value.toFixed(6) : ''
}

/**
 * 高德地图标记链接。
 *
 * `position` 是 **`经度,纬度`**（高德和多数国内地图都是 lng 在前），坐标必须是
 * **原始 GCJ-02**：喂 WGS 会让链接里的点和纠正后的 TG 位置差开几百米。
 */
export function buildAmapMarkerUrl(latitude: number, longitude: number, name?: string): string {
  const position = `${fixed6(longitude)},${fixed6(latitude)}`
  const label = (name || '').trim() || '位置'
  return `https://uri.amap.com/marker?position=${position}&name=${encodeURIComponent(label)}`
}

/**
 * 给一条位置消息补上「在高德地图中查看」回链。
 *
 * 只在中国境内追加：境外的 QQ 坐标本来就没被偏移，回链带过去的点跟 TG 上的完全
 * 一致，回链没有存在意义（也会把本来干净的正文撑长）。境外返回原文本。
 *
 * `text` 为空时只返回链接本身。
 */
export function appendAmapLink(text: string | undefined, latitude: number, longitude: number, name?: string): string {
  const base = typeof text === 'string' ? text : ''
  if (!isInChina(latitude, longitude)) {
    return base
  }
  const url = buildAmapMarkerUrl(latitude, longitude, name)
  return base.trim() ? `${base}\n${url}` : url
}
