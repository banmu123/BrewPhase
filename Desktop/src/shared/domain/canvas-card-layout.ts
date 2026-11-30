/**
 * Canvas 链接卡的封面布局（渲染与 E2E 共用的唯一来源）。
 *
 * 之前比例写死在 CanvasPage 里，测试又各自抄一份 0.46——改比例那天，
 * E2E 里「点播放按钮」的坐标就悄悄点到了卡片空白处。这里收成一份。
 */

/** 有封面时的占比（相对卡片高度）。 */
export const LINK_COVER_RATIO = 0.58
/** 封面高度上限：拉高的卡片也用得上大图。 */
export const LINK_COVER_MAX = 180
/** 封面高度下限：很小的卡片也不至于把封面压没。 */
export const LINK_COVER_MIN = 64

/**
 * 封面高度（世界坐标）。`hasCover` 为 false 时返回 0 —— 卡片不留空白封面区，
 * 正文直接从顶部排起。
 */
export function linkCoverHeight(cardHeight: number, hasCover: boolean): number {
  if (!hasCover) return 0
  return Math.max(LINK_COVER_MIN, Math.min(LINK_COVER_MAX, cardHeight * LINK_COVER_RATIO))
}
