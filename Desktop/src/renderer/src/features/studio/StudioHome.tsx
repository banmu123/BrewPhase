import { useCallback, useEffect, useState } from 'react'
import { PERSONAL_DIRECTION_UI_ENABLED, type Bean, type Canvas, type RecordItem } from '@shared/contracts'
import { api } from '../../shared/api'
import { useI18n } from '../../i18n'
import { useAppStore } from '../../app/store'
import { WorkContextSection } from './WorkContextSection'
import { PersonalDirectionPanel } from './PersonalDirectionPanel'
import { CoffeeStack } from './CoffeeStack'
import { RecordsStack } from './RecordsStack'
import { CanvasStack } from './CanvasStack'
import { StackSection } from './StackSection'
import { StudioAccountBadge } from './StudioAccountBadge'
import { useTimeGreeting } from './useTimeGreeting'
import { WebCardShelf } from './WebCardShelf'
import { RoundtableSection } from './RoundtableSection'

/**
 * Studio Home：应用默认首页，也是三个空间的唯一入口。
 *
 * 只读三空间已有 API 的**真实数据**，不复制业务对象、不生成假封面；
 * 首页本身只是引用式预览，后续要固定内容时加的是引用关系而非副本。
 * 预览数量刻意收敛：Records 取 8 条、Deck 只摆前 5 张（DECK_LIMIT），
 * Canvas 3 块，Coffee 5 包，避免一次加载过多媒体。
 *
 * 版面是「一张桌子」而不是三块面板：左列是桌上正在用的东西（咖啡架在上、
 * 画布稿纸在下且向内缩进），右列是摊开的收藏库。三块内容共享同一张桌面
 * 底色，只靠一条发丝线、留白与字号分层——没有谁被装进一个矩形里。
 */
export function StudioHome() {
  const { t } = useI18n()
  const greeting = useTimeGreeting()
  const setModule = useAppStore((state) => state.setModule)
  const [beans, setBeans] = useState<Bean[]>([])
  const [records, setRecords] = useState<RecordItem[]>([])
  const [canvases, setCanvases] = useState<Canvas[]>([])
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const [nextBeans, nextRecords, nextCanvases] = await Promise.all([
        api.coffee.listBeans(),
        api.records.list({ search: '', carrier: null, tagId: null, limit: 8, offset: 0 }),
        api.canvas.list()
      ])
      setBeans(nextBeans)
      setRecords(nextRecords)
      setCanvases(nextCanvases)
    } catch (cause) {
      setError((cause as Error).message)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // 本地写入/MCP、以及 iOS 同步进来后首页要跟着更新；回到首页也会重新 mount 取一次。
  useEffect(() => api.app.onChanged(() => void load()), [load])
  useEffect(() => api.sync.onChanged(() => void load()), [load])

  return (
    <div className="studio-home">
      <div className="studio-home__inner">
        <header className="studio-hero">
          <span className="overline">{t.studio.overline}</span>
          {/* 已登录时问候语后面跟「谁在桌前」：头像 + 名称就贴在「下午好」这一行；
              未登录时 StudioAccountBadge 返回 null，这一行与改动前完全一样。 */}
          <div className="studio-hero__greeting">
            <h1 className="studio-hero__title">{t.studio.greeting[greeting]}</h1>
            <StudioAccountBadge />
          </div>
          <p className="studio-hero__sub">{t.studio.greetingSubtitle}</p>
        </header>

        {error && <div className="error">{error}</div>}

        <div className="studio-desk">
          <StackSection
            space="coffee"
            overline={t.studio.coffee.overline}
            label={t.navigation.coffee}
            hint={t.studio.coffee.hint}
            count={t.studio.coffee.count(beans.length)}
            openLabel={t.studio.coffee.open}
            onOpen={() => setModule('coffee')}
          >
            <CoffeeStack beans={beans} />
          </StackSection>

          <StackSection
            space="canvas"
            overline={t.studio.canvas.overline}
            label={t.navigation.canvas}
            hint={t.studio.canvas.hint}
            count={t.studio.canvas.count(canvases.length)}
            openLabel={t.studio.canvas.open}
            onOpen={() => setModule('canvas')}
          >
            <CanvasStack canvases={canvases} />
          </StackSection>

          <StackSection
            space="records"
            overline={t.studio.records.overline}
            label={t.navigation.records}
            hint={t.studio.records.hint}
            openLabel={t.studio.records.open}
            onOpen={() => setModule('records')}
          >
            <RecordsStack items={records} />
          </StackSection>
        </div>

        {/* 桌面之下是「正在用的网页 + 圆桌」：两张新工作层（Roundtable Phase 1）。
            网页卡片架在上（当前打开的网页），AI 圆桌在下（把卡片拖进去讨论）。 */}
        <WebCardShelf />
        <RoundtableSection />

        {/* 先方向（要去哪），再手头的工作（现在在做什么）——
            这是规格 §8 的顺序：My Direction 在 Current Activity 之上。
            暂时屏蔽（PERSONAL_DIRECTION_UI_ENABLED=false，用户要求）：只收起入口，
            底层 Service / IPC / MCP 与数据原样保留。 */}
        {PERSONAL_DIRECTION_UI_ENABLED && <PersonalDirectionPanel />}
        <WorkContextSection />
      </div>
    </div>
  )
}
