import type { CoffeeLog, CoffeeLogDraft } from '../../../shared/contracts'
import type { Db } from '../../database/client'
import {
  createCoffeeLog,
  deleteCoffeeLog,
  getCoffeeLog,
  listCoffeeLogs,
  updateCoffeeLog
} from '../../database/repositories/coffee-logs'

/**
 * 品饮记录的业务入口。
 *
 * 目前规则很薄（名称 trim 必填由 repository 统一守），但 Renderer 必须经过
 * 这一层而不是直连 SQLite：后续加校验/审计/权限时只改这里，IPC 面不动。
 */
export class CoffeeLogService {
  constructor(
    private readonly db: Db,
    private readonly deviceId: string
  ) {}

  list(): CoffeeLog[] {
    return listCoffeeLogs(this.db)
  }

  get(id: string): CoffeeLog | null {
    return getCoffeeLog(this.db, id)
  }

  create(draft: CoffeeLogDraft): CoffeeLog {
    return createCoffeeLog(this.db, this.deviceId, draft)
  }

  update(id: string, draft: CoffeeLogDraft): CoffeeLog {
    return updateCoffeeLog(this.db, this.deviceId, id, draft)
  }

  remove(id: string): void {
    deleteCoffeeLog(this.db, this.deviceId, id)
  }
}
