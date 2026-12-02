import {
  SYMMETRIC_RECORD_RELATION_TYPES,
  type RecordRelationType
} from '../contracts/entities/record-relation'

/**
 * Record Relation 的领域规范化。
 *
 * 为什么放在 shared/domain 而不是某个调用方：对称关系的端点顺序一旦由
 * 「谁先调用谁决定」，同一事实就会因为 UI / MCP / 导入路径不同而写出
 * 两条记录。规范化必须发生在领域写入边界，所有入口共用同一条规则。
 */

const SYMMETRIC_TYPES: ReadonlySet<string> = new Set(SYMMETRIC_RECORD_RELATION_TYPES)

/** 对称关系：contradicts / related_to。 */
export function isSymmetricRelationType(type: RecordRelationType): boolean {
  return SYMMETRIC_TYPES.has(type)
}

/**
 * 规范化关系端点。
 *
 * - 有向关系（references / supports / produces / validates）：**原样返回**，
 *   A produces B 与 B produces A 是两条不同关系，不能按字典序合并。
 * - 对称关系（contradicts / related_to）：按字典序固定端点，保证调用方
 *   传入 (A,B) 或 (B,A) 最终都落到同一行。
 *
 * 只做顺序选择，不做 trim / 大小写折叠——ID 的合法性由写入前的校验负责，
 * 这里悄悄改写字符串会让「查不到刚写的关系」变得无法解释。
 */
export function canonicalRelationEndpoints(
  sourceRecordID: string,
  targetRecordID: string,
  relationshipType: RecordRelationType
): { sourceRecordID: string; targetRecordID: string } {
  if (!isSymmetricRelationType(relationshipType)) {
    return { sourceRecordID, targetRecordID }
  }
  return sourceRecordID <= targetRecordID
    ? { sourceRecordID, targetRecordID }
    : { sourceRecordID: targetRecordID, targetRecordID: sourceRecordID }
}
