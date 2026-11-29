import { describe, expect, it } from 'bun:test'
import { appendAmapLink, buildAmapMarkerUrl, gcj02ToWgs84, isInChina } from '../geo.js'

/** 两点间球面距离（米）：只用来验证「纠偏量级对不对」，不用高德/Google 的 SDK。 */
function distanceMeters(
  a: { latitude: number, longitude: number },
  b: { latitude: number, longitude: number },
): number {
  const R = 6371008.8
  const toRad = (deg: number) => (deg * Math.PI) / 180
  const dLat = toRad(b.latitude - a.latitude)
  const dLng = toRad(b.longitude - a.longitude)
  const lat1 = toRad(a.latitude)
  const lat2 = toRad(b.latitude)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

/** 真实 GCJ 坐标（QQ 位置消息里的值） */
const TIANANMEN = { latitude: 39.908692, longitude: 116.397477 }
const SHANGHAI = { latitude: 31.230416, longitude: 121.473701 }
const GUANGZHOU = { latitude: 23.129163, longitude: 113.264435 }

describe('gcj02ToWgs84', () => {
  it('天安门：纠偏后偏移量落在 300~600 米（实测约 555 米）', () => {
    const wgs = gcj02ToWgs84(TIANANMEN.latitude, TIANANMEN.longitude)

    const offset = distanceMeters(TIANANMEN, wgs)
    expect(offset).toBeGreaterThan(300)
    expect(offset).toBeLessThan(600)
  })

  it('天安门：结果贴近公认的 WGS 值（39.9072 / 116.3912）', () => {
    const wgs = gcj02ToWgs84(TIANANMEN.latitude, TIANANMEN.longitude)

    expect(wgs.latitude).toBeCloseTo(39.9073, 3)
    expect(wgs.longitude).toBeCloseTo(116.3912, 3)
    // 方向不能反：GCJ 在北在东，WGS 更小
    expect(wgs.latitude).toBeLessThan(TIANANMEN.latitude)
    expect(wgs.longitude).toBeLessThan(TIANANMEN.longitude)
  })

  it('上海 / 广州：纠偏量级同样是几百米（不是只对北京成立）', () => {
    for (const city of [SHANGHAI, GUANGZHOU]) {
      const offset = distanceMeters(city, gcj02ToWgs84(city.latitude, city.longitude))
      expect(offset).toBeGreaterThan(300)
      expect(offset).toBeLessThan(700)
    }
  })

  it('境外坐标原值返回：纽约 / 伦敦 / 东京一个数都不能变', () => {
    const overseas = [
      { latitude: 40.7128, longitude: -74.0060 }, // 纽约
      { latitude: 51.5074, longitude: -0.1278 }, // 伦敦
      { latitude: 35.6812, longitude: 139.7671 }, // 东京
      { latitude: -33.8688, longitude: 151.2093 }, // 悉尼
    ]

    for (const point of overseas) {
      expect(gcj02ToWgs84(point.latitude, point.longitude)).toEqual(point)
    }
  })

  it('非有限数不参与计算（NaN / Infinity 原样返回）', () => {
    expect(gcj02ToWgs84(Number.NaN, 116.4)).toEqual({ latitude: Number.NaN, longitude: 116.4 })
    expect(gcj02ToWgs84(39.9, Number.POSITIVE_INFINITY)).toEqual({ latitude: 39.9, longitude: Number.POSITIVE_INFINITY })
  })

  it('isInChina：境内 true、境外 false、边界外 false', () => {
    expect(isInChina(TIANANMEN.latitude, TIANANMEN.longitude)).toBe(true)
    expect(isInChina(19.5, 109.8)).toBe(true) // 海南
    expect(isInChina(40.7128, -74.006)).toBe(false)
    expect(isInChina(35.6812, 139.7671)).toBe(false)
    expect(isInChina(Number.NaN, 116.4)).toBe(false)
  })
})

describe('buildAmapMarkerUrl', () => {
  it('position 用**原始 GCJ 坐标**且顺序是 `经度,纬度`', () => {
    const url = buildAmapMarkerUrl(TIANANMEN.latitude, TIANANMEN.longitude, '天安门')

    expect(url.startsWith('https://uri.amap.com/marker?position=')).toBe(true)
    // 原始值，不是 gcj02ToWgs84 之后的值
    expect(url).toContain('position=116.397477,39.908692')
    expect(url).not.toContain('116.391')
    expect(url).not.toContain('39.907')
  })

  it('name 走 URL 编码；没有名字时给「位置」', () => {
    expect(buildAmapMarkerUrl(TIANANMEN.latitude, TIANANMEN.longitude, '天安门'))
      .toContain('&name=%E5%A4%A9%E5%AE%89%E9%97%A8')
    expect(buildAmapMarkerUrl(TIANANMEN.latitude, TIANANMEN.longitude)).toEndWith('&name=%E4%BD%8D%E7%BD%AE')
  })

  it('名字里有 & 和空格也不会拆坏查询串', () => {
    const url = buildAmapMarkerUrl(SHANGHAI.latitude, SHANGHAI.longitude, 'A&B 咖啡')

    expect(url.split('&')).toHaveLength(2)
    expect(url).toContain('name=A%26B%20%E5%92%96%E5%95%A1')
  })
})

describe('appendAmapLink', () => {
  it('正文后面接一行高德链接（境内）', () => {
    const text = appendAmapLink('张三: 在这', TIANANMEN.latitude, TIANANMEN.longitude, '天安门')

    expect(text.split('\n')).toHaveLength(2)
    expect(text.split('\n')[0]).toBe('张三: 在这')
    expect(text.split('\n')[1]).toContain('position=116.397477,39.908692')
  })

  it('正文为空时只给链接', () => {
    expect(appendAmapLink('', TIANANMEN.latitude, TIANANMEN.longitude, 'X')).toStartWith('https://uri.amap.com/marker')
    expect(appendAmapLink(undefined, TIANANMEN.latitude, TIANANMEN.longitude, 'X')).toStartWith('https://uri.amap.com/marker')
  })

  it('境外坐标不追加（那边 QQ 给的就是 WGS，回链没有意义）', () => {
    expect(appendAmapLink('hello', 40.7128, -74.006)).toBe('hello')
    expect(appendAmapLink('', 51.5074, -0.1278)).toBe('')
  })
})
