/** 断言辅助：断言错误码，避免各测试重复写 try/catch。 */

export function errorCode(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      return String((error as { code: unknown }).code)
    }
    throw error
  }
  throw new Error('期望抛出领域错误，但没有抛出')
}

export async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      return String((error as { code: unknown }).code)
    }
    throw error
  }
  throw new Error('期望 Promise 被拒绝，但成功完成了')
}
